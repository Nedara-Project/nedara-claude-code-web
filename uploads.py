"""Files attached to a message from the web.

Each upload is written to data/uploads/<id>/<name> (0600, folders 0700) and
referenced by its id when the message is sent. Claude gets:

- small images inline, as image blocks it sees right away;
- a note listing every attached file with its absolute path, so it can open
  them with its Read tool (PDFs, text, code, larger images...). The uploads
  folder is passed to the CLI with --add-dir, so reading them needs no
  permission prompt.

The note is wrapped in <attached-files> so the transcript reader can show the
files as attachments instead of raw text.
"""

import base64
import os
import re
import secrets
import shutil
import threading
import time
from pathlib import Path

from workspace import clean_filename

INLINE_IMAGE_MAX_BYTES = 3_750_000  # 5 MB once base64-encoded: the API limit per image
ATTACHMENTS_PER_MESSAGE = 20
_ID_RE = re.compile(r'^[A-Za-z0-9_-]{16,32}$')

# Magic numbers of the image formats the API accepts inline.
_IMAGE_SIGNATURES = (
    (b'\x89PNG\r\n\x1a\n', 'image/png'),
    (b'\xff\xd8\xff', 'image/jpeg'),
    (b'GIF87a', 'image/gif'),
    (b'GIF89a', 'image/gif'),
)


def sniff_image(path):
    """The media type of a PNG, JPEG, GIF or WebP file, from its first bytes."""
    with open(path, 'rb') as fh:
        head = fh.read(16)
    for signature, media_type in _IMAGE_SIGNATURES:
        if head.startswith(signature):
            return media_type
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'image/webp'
    return ''


def human_size(size):
    if size < 1024:
        return f'{size} B'
    if size < 1024 * 1024:
        return f'{size / 1024:.1f} KB'
    return f'{size / 1024 / 1024:.1f} MB'


class UploadError(Exception):
    pass


class AttachmentStore:
    def __init__(self, root, max_bytes, retention_days):
        self.root = Path(root)
        self.max_bytes = max_bytes
        self.retention = retention_days * 86400
        self._lock = threading.Lock()
        self.root.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.root, 0o700)
        except PermissionError:
            pass

    def save(self, filename, stream):
        """Store an uploaded file; returns its description for the browser."""
        upload_id = secrets.token_urlsafe(12)
        folder = self.root / upload_id
        folder.mkdir(mode=0o700)
        path = folder / clean_filename(filename)
        size = 0
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as fh:
                while chunk := stream.read(1024 * 1024):
                    size += len(chunk)
                    if size > self.max_bytes:
                        raise UploadError(f'Attachments are limited to {self.max_bytes // (1024 * 1024)} MB.')
                    fh.write(chunk)
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        return self.describe(upload_id)

    def path_of(self, upload_id):
        if not upload_id or not _ID_RE.match(upload_id):
            return None
        folder = self.root / upload_id
        try:
            files = [p for p in folder.iterdir() if p.is_file()]
        except OSError:
            return None
        return files[0] if len(files) == 1 else None

    def describe(self, upload_id):
        path = self.path_of(upload_id)
        if not path:
            raise UploadError('This attachment is gone. Attach the file again.')
        size = path.stat().st_size
        media_type = sniff_image(path)
        return {
            'id': upload_id, 'name': path.name, 'size': size, 'path': str(path),
            'image': bool(media_type), 'inline': bool(media_type) and size <= INLINE_IMAGE_MAX_BYTES,
        }

    def discard(self, upload_id):
        path = self.path_of(upload_id)
        if path:
            shutil.rmtree(path.parent, ignore_errors=True)

    def resolve_served(self, raw_path):
        """The attachment at `raw_path` (as written in a transcript), if it is one of ours."""
        try:
            path = Path(raw_path).resolve()
        except (OSError, RuntimeError, ValueError):
            return None
        root = self.root.resolve()
        if path.parent.parent != root or not _ID_RE.match(path.parent.name) or not path.is_file():
            return None
        return path

    def content_blocks(self, prompt, upload_ids):
        """The user message content for a prompt with attachments."""
        if len(upload_ids) > ATTACHMENTS_PER_MESSAGE:
            raise UploadError(f'At most {ATTACHMENTS_PER_MESSAGE} attachments per message.')
        items = [self.describe(upload_id) for upload_id in upload_ids]
        blocks = [{'type': 'text', 'text': prompt}] if prompt else []
        for item in items:
            if item['inline']:
                data = Path(item['path']).read_bytes()
                blocks.append({'type': 'image', 'source': {
                    'type': 'base64', 'media_type': sniff_image(item['path']),
                    'data': base64.b64encode(data).decode(),
                }})
        lines = [
            '<attached-files>',
            'The user attached these files to the message. They are saved on this machine: '
            'open them with the Read tool when needed.',
        ]
        for item in items:
            kind = 'image, also shown inline' if item['inline'] else 'file'
            lines.append(f'- {item["path"]} ({human_size(item["size"])}, {kind})')
        lines.append('</attached-files>')
        blocks.append({'type': 'text', 'text': '\n'.join(lines)})
        return blocks, items

    def cleanup(self):
        """Delete attachments older than the retention period."""
        if self.retention <= 0:
            return 0
        limit = time.time() - self.retention
        removed = 0
        with self._lock:
            for folder in self.root.iterdir():
                try:
                    if folder.is_dir() and _ID_RE.match(folder.name) and folder.stat().st_mtime < limit:
                        shutil.rmtree(folder, ignore_errors=True)
                        removed += 1
                except OSError:
                    continue
        return removed
