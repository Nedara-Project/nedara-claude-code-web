"""A shell per session, run in a pseudo-terminal and shown with xterm.js.

Each terminal belongs to a session id and starts in the session folder. It
outlives the browsers watching it: closing the pane or the tab only detaches,
and the recent output (scrollback) is replayed to whoever attaches next. It ends
when its shell exits, when it is killed from the UI, or when the app stops.

Output is read by one thread per terminal and pushed to the Socket.IO room
`term:<session id>`.
"""

import codecs
import fcntl
import logging
import os
import pwd
import select
import signal
import struct
import termios
import threading
import time
import warnings
from pathlib import Path

log = logging.getLogger(__name__)

READ_CHUNK = 64 * 1024
COALESCE_SECONDS = 0.012


class TerminalError(Exception):
    pass


def default_shell():
    try:
        shell = pwd.getpwuid(os.getuid()).pw_shell
    except KeyError:
        shell = ''
    return shell if shell and os.access(shell, os.X_OK) else os.environ.get('SHELL') or '/bin/sh'


def _set_size(fd, cols, rows):
    cols = max(2, min(int(cols or 80), 1000))
    rows = max(1, min(int(rows or 24), 500))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


class Terminal:
    def __init__(self, manager, session_id, cwd, cols, rows):
        self.manager = manager
        self.session_id = session_id
        self.cwd = cwd
        self.shell = manager.config.terminal_shell or default_shell()
        self.started_at = time.time()
        self.scrollback = []
        self.scrollback_size = 0
        self.position = 0  # characters of output so far, to line up replay and live output
        self.clients = set()
        self.exit_code = None
        self._status = None
        self.lock = threading.Lock()

        env = dict(os.environ)
        for name in ('CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'WERKZEUG_RUN_MAIN', 'WERKZEUG_SERVER_FD'):
            env.pop(name, None)
        env.update(TERM='xterm-256color', COLORTERM='truecolor', NCCW_SESSION_ID=session_id)
        env.setdefault('LANG', 'C.UTF-8')
        argv = [self.shell, '-l']

        with warnings.catch_warnings():
            # The child only calls chdir and exec: fork from a threaded process is safe here.
            warnings.simplefilter('ignore', DeprecationWarning)
            import pty
            pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.chdir(cwd)
                os.execvpe(argv[0], argv, env)
            finally:
                os._exit(127)
        self.pid = pid
        self.fd = fd
        _set_size(fd, cols, rows)
        self.thread = threading.Thread(target=self._read_loop, name=f'term-{session_id[:8]}', daemon=True)
        self.thread.start()

    @property
    def room(self):
        return f'term:{self.session_id}'

    @property
    def alive(self):
        return self.exit_code is None

    def info(self):
        return {
            'session_id': self.session_id, 'shell': Path(self.shell).name, 'cwd': self.cwd,
            'pid': self.pid, 'started_at': self.started_at, 'alive': self.alive, 'exit_code': self.exit_code,
        }

    def _remember(self, text):
        limit = self.manager.config.terminal_scrollback_kb * 1024
        with self.lock:
            self.scrollback.append(text)
            self.scrollback_size += len(text)
            self.position += len(text)
            while self.scrollback_size > limit and len(self.scrollback) > 1:
                self.scrollback_size -= len(self.scrollback.pop(0))
            return self.position

    def replay(self):
        """(recent output, position after it): live chunks up to that position are already in it."""
        with self.lock:
            return ''.join(self.scrollback), self.position

    def _read_loop(self):
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        while True:
            ready, _, _ = select.select([self.fd], [], [], 0.5)
            if not ready:
                # A background job may keep the terminal open after the shell
                # has gone: the shell's exit ends the terminal anyway.
                if self._reap(block=False):
                    break
                continue
            try:
                data = os.read(self.fd, READ_CHUNK)
            except OSError:
                data = b''
            if not data:
                break
            # Gather what follows right away into one message, so a burst of
            # output does not flood the socket with tiny frames.
            while len(data) < READ_CHUNK * 4:
                ready, _, _ = select.select([self.fd], [], [], COALESCE_SECONDS)
                if not ready:
                    break
                try:
                    more = os.read(self.fd, READ_CHUNK)
                except OSError:
                    more = b''
                if not more:
                    break
                data += more
            text = decoder.decode(data)
            if text:
                position = self._remember(text)
                self.manager.emit('term_output', {'session_id': self.session_id, 'data': text, 'pos': position}, self.room)
        self._finish()

    def _reap(self, block):
        try:
            pid, status = os.waitpid(self.pid, 0 if block else os.WNOHANG)
        except ChildProcessError:
            self._status = -1
            return True
        if pid == 0:
            return False
        self._status = os.waitstatus_to_exitcode(status)
        return True

    def _finish(self):
        if self._status is None and not self._reap(block=False):
            try:
                os.killpg(self.pid, signal.SIGHUP)
            except ProcessLookupError:
                pass
            self._reap(block=True)
        try:
            os.close(self.fd)
        except OSError:
            pass
        self.exit_code = self._status
        self.manager._ended(self)
        self.manager.emit('term_exit', {'session_id': self.session_id, 'code': self.exit_code}, self.room)

    def write(self, data):
        if not self.alive:
            return
        payload = data.encode('utf-8', 'replace')
        while payload:
            try:
                written = os.write(self.fd, payload)
            except BlockingIOError:
                select.select([], [self.fd], [], 1)
                continue
            except OSError:
                return
            payload = payload[written:]

    def resize(self, cols, rows):
        if self.alive:
            try:
                _set_size(self.fd, cols, rows)
            except OSError:
                pass

    def kill(self):
        if not self.alive:
            return
        for sig, wait in ((signal.SIGHUP, 1.0), (signal.SIGKILL, 0)):
            try:
                os.killpg(self.pid, sig)
            except ProcessLookupError:
                return
            deadline = time.time() + wait
            while time.time() < deadline:
                if not self.alive:
                    return
                time.sleep(0.05)


class TerminalManager:
    def __init__(self, config, emit):
        self.config = config
        self.emit = emit
        self.terminals = {}
        self.lock = threading.Lock()

    def get(self, session_id):
        return self.terminals.get(session_id)

    def open(self, session_id, cwd, cols, rows):
        """The running terminal of a session, started if needed. Returns (terminal, created)."""
        with self.lock:
            terminal = self.terminals.get(session_id)
            if terminal and terminal.alive:
                return terminal, False
            if not self.config.is_allowed_path(cwd) or not Path(cwd).is_dir():
                raise TerminalError('The session folder does not exist any more, or is outside the allowed roots.')
            if sum(1 for t in self.terminals.values() if t.alive) >= self.config.terminal_max:
                raise TerminalError(f'Too many terminals open ({self.config.terminal_max}). Close one first.')
            try:
                terminal = Terminal(self, session_id, cwd, cols, rows)
            except OSError as exc:
                raise TerminalError(f'Could not start the shell: {exc}') from exc
            self.terminals[session_id] = terminal
        return terminal, True

    def _ended(self, terminal):
        with self.lock:
            if self.terminals.get(terminal.session_id) is terminal:
                del self.terminals[terminal.session_id]

    def detach_client(self, sid):
        for terminal in list(self.terminals.values()):
            terminal.clients.discard(sid)

    def shutdown(self):
        """Hang up every shell at once, then kill what is left."""
        alive = [t for t in self.terminals.values() if t.alive]
        for sig, wait in ((signal.SIGHUP, 1.0), (signal.SIGKILL, 0)):
            for terminal in alive:
                try:
                    os.killpg(terminal.pid, sig)
                except ProcessLookupError:
                    pass
            deadline = time.time() + wait
            while time.time() < deadline and any(t.alive for t in alive):
                time.sleep(0.05)
            alive = [t for t in alive if t.alive]
