"""A session's working folder: git changes, and the file browser / manager.

Every path is resolved and checked against the session folder and the allowed
roots, so symlinks and `..` cannot escape them. Files matching the deny list are
never read, written, renamed or deleted. Git runs without a shell, with a
timeout and an output cap.
"""

import fnmatch
import os
import shutil
import subprocess
import unicodedata
from pathlib import Path

GIT_TIMEOUT = 10
DIFF_MAX_BYTES = 400 * 1024
LIST_MAX_ENTRIES = 500
HIDDEN_NAMES = ('.git', 'node_modules', '__pycache__', '.venv')
COPY_CHUNK = 1024 * 1024


class WorkspaceError(Exception):
    pass


def _git(cwd, *args):
    try:
        proc = subprocess.run(
            ['git', '-C', str(cwd), '--no-pager', *args],
            capture_output=True, timeout=GIT_TIMEOUT, check=False,
            env={'GIT_OPTIONAL_LOCKS': '0', 'LANG': 'C', 'HOME': os.environ.get('HOME', ''), 'PATH': os.environ.get('PATH', '/usr/bin:/bin')},
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise WorkspaceError(f'git failed: {exc}') from exc
    return proc.returncode, proc.stdout[:DIFF_MAX_BYTES].decode('utf-8', 'replace')


def git_changes(cwd):
    """Status and diff of the git repository containing `cwd`, if any."""
    code, top = _git(cwd, 'rev-parse', '--show-toplevel')
    if code != 0:
        return {'repo': False}
    _, branch = _git(cwd, 'branch', '--show-current')
    _, status = _git(cwd, 'status', '--porcelain=v1', '--untracked-files=normal')
    _, diff = _git(cwd, 'diff', 'HEAD', '--no-color', '--no-ext-diff', '--stat=200', '--patch')
    files = []
    for line in status.splitlines():
        if len(line) > 3:
            files.append({'status': line[:2].strip() or '?', 'path': line[3:]})
    return {
        'repo': True,
        'root': top.strip(),
        'branch': branch.strip(),
        'files': files,
        'diff': diff,
        'truncated': len(diff.encode()) >= DIFF_MAX_BYTES,
    }


def clean_filename(name, fallback='file'):
    """A single safe path component from a user-given file name."""
    name = unicodedata.normalize('NFC', str(name or '')).replace('\\', '/').split('/')[-1]
    name = ''.join(ch for ch in name if ch >= ' ' and ch != '\x7f').strip()
    if name in ('', '.', '..'):
        return fallback
    return name[:200]


def check_name(name):
    """Validate a name typed in the file manager (new folder, rename...)."""
    name = (name or '').strip()
    if not name or name in ('.', '..') or '/' in name or '\\' in name or '\x00' in name:
        raise WorkspaceError('Invalid name.')
    if any(ch < ' ' for ch in name) or len(name.encode()) > 255:
        raise WorkspaceError('Invalid name.')
    return name


class FileViewer:
    def __init__(self, config):
        self.config = config

    def _resolve(self, base, rel):
        base = Path(base).resolve()
        if not self.config.is_allowed_path(base):
            raise WorkspaceError('This folder is outside the allowed roots.')
        target = (base / (rel or '.')).resolve()
        if target != base and base not in target.parents:
            raise WorkspaceError('This path is outside the session folder.')
        return base, target

    def _denied(self, path):
        return any(fnmatch.fnmatch(part, pattern) for part in path.parts for pattern in self.config.file_denylist)

    def list(self, base, rel=''):
        base, target = self._resolve(base, rel)
        if not target.is_dir():
            raise WorkspaceError('Not a folder.')
        entries = []
        for child in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
            if child.name in HIDDEN_NAMES:
                continue
            try:
                stat = child.stat()
            except OSError:  # dangling symlink
                stat = None
            is_dir = child.is_dir()
            entries.append({
                'name': child.name,
                'path': str(child.relative_to(base)),
                'dir': is_dir,
                'denied': self._denied(child.relative_to(base)),
                'size': stat.st_size if stat and not is_dir else None,
                'mtime': stat.st_mtime if stat else None,
            })
            if len(entries) >= LIST_MAX_ENTRIES:
                break
        return {'path': str(target.relative_to(base)) if target != base else '', 'entries': entries}

    # ── File manager (write operations) ────────────────────────────────────

    def _entry(self, base, rel):
        """(base, unresolved entry path) for an existing entry inside the folder.

        The parent is resolved and confined; the entry itself is not, so renaming
        or deleting a symlink acts on the link, never on what it points to.
        """
        rel = (rel or '').strip('/')
        if not rel:
            raise WorkspaceError('The session folder itself cannot be changed here.')
        parent_rel, _, name = rel.rpartition('/')
        base, parent = self._resolve(base, parent_rel)
        entry = parent / check_name(name)
        if not os.path.lexists(entry):
            raise WorkspaceError('This file no longer exists.')
        if self._denied(entry.relative_to(base)):
            raise WorkspaceError('This file matches the deny list and cannot be changed.')
        return base, entry

    def _new_entry(self, base, rel_dir, name):
        base, folder = self._resolve(base, rel_dir)
        if not folder.is_dir():
            raise WorkspaceError('Not a folder.')
        target = folder / check_name(name)
        if self._denied(target.relative_to(base)):
            raise WorkspaceError('This name matches the deny list.')
        return base, target

    def download_path(self, base, rel):
        """Resolved path of a file that may be downloaded."""
        base, target = self._resolve(base, rel)
        if self._denied(target.relative_to(base)):
            raise WorkspaceError('This file matches the deny list and cannot be downloaded.')
        if not target.is_file():
            raise WorkspaceError('Not a file.')
        return target

    def mkdir(self, base, rel_dir, name):
        base, target = self._new_entry(base, rel_dir, name)
        if os.path.lexists(target):
            raise WorkspaceError(f'"{target.name}" already exists.')
        target.mkdir()
        return str(target.relative_to(base))

    def create(self, base, rel_dir, name):
        base, target = self._new_entry(base, rel_dir, name)
        try:
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError as exc:
            raise WorkspaceError(f'"{target.name}" already exists.') from exc
        os.close(fd)
        return str(target.relative_to(base))

    def save(self, base, rel, content):
        """Overwrite an existing text file, keeping its permissions."""
        base, target = self._resolve(base, rel)
        if self._denied(target.relative_to(base)):
            raise WorkspaceError('This file matches the deny list and cannot be changed.')
        if not target.is_file():
            raise WorkspaceError('Not a file.')
        data = content.encode('utf-8')
        if len(data) > self.config.file_max_kb * 1024:
            raise WorkspaceError(f'Files larger than {self.config.file_max_kb} KB cannot be edited here.')
        with open(target, 'wb') as fh:
            fh.write(data)
        return {'path': str(target.relative_to(base)), 'size': len(data)}

    def rename(self, base, rel, new_name):
        base, entry = self._entry(base, rel)
        target = entry.parent / check_name(new_name)
        if self._denied(target.relative_to(base)):
            raise WorkspaceError('This name matches the deny list.')
        if os.path.lexists(target):
            raise WorkspaceError(f'"{target.name}" already exists.')
        entry.rename(target)
        return str(target.relative_to(base))

    def delete(self, base, rel):
        base, entry = self._entry(base, rel)
        if entry.is_dir() and not entry.is_symlink():
            denied = [p for p in entry.rglob('*') if self._denied(p.relative_to(base))]
            if denied:
                raise WorkspaceError('This folder holds files of the deny list: delete it from a terminal.')
            shutil.rmtree(entry)
        else:
            entry.unlink()

    def upload(self, base, rel_dir, filename, stream, overwrite=False):
        """Write an uploaded file into a folder; returns its relative path."""
        base, target = self._new_entry(base, rel_dir, clean_filename(filename))
        if os.path.lexists(target):
            if not overwrite:
                raise FileExistsError(target.name)
            if target.is_dir() or target.is_symlink():
                raise WorkspaceError(f'"{target.name}" is a folder or a link and cannot be replaced.')
        tmp = target.with_name(f'.{target.name}.upload-{os.getpid()}')
        try:
            with open(tmp, 'wb') as fh:
                shutil.copyfileobj(stream, fh, COPY_CHUNK)
            os.replace(tmp, target)
        finally:
            if tmp.exists():
                tmp.unlink()
        return str(target.relative_to(base))

    def read(self, base, rel):
        base, target = self._resolve(base, rel)
        if self._denied(target.relative_to(base)):
            raise WorkspaceError('This file matches the deny list and cannot be shown.')
        if not target.is_file():
            raise WorkspaceError('Not a file.')
        size = target.stat().st_size
        limit = self.config.file_max_kb * 1024
        with open(target, 'rb') as fh:
            data = fh.read(limit)
        if b'\x00' in data[:8192]:
            return {'path': rel, 'binary': True, 'size': size}
        return {
            'path': rel,
            'binary': False,
            'size': size,
            'truncated': size > limit,
            'content': data.decode('utf-8', 'replace'),
        }
