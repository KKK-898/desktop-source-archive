"""Select a byte-stream transport without changing desktop IPC framing."""
import errno
import os
from pathlib import Path

from bridge.platforms.posix.transport import connect_stream as connect_unix_stream
from bridge.platforms.windows.transport import WindowsPipe


def ipc_endpoint(codex_home):
    if os.name == 'nt':
        return r'\\.\pipe\codex-ipc'
    return str(Path(codex_home) / 'ipc/ipc.sock')


def connect_stream(path, timeout=5):
    if os.name == 'nt':
        return WindowsPipe.connect(str(path), timeout)
    return connect_unix_stream(path, timeout)


def connection_failure_code(error):
    """Classify transport failures without guessing which desktop is installed."""
    winerror = getattr(error, 'winerror', None)
    if winerror in (2, 3) or (winerror is None and error.errno == errno.ENOENT):
        return 'desktop_endpoint_missing'
    if winerror == 5 or (winerror is None and error.errno in (errno.EACCES, errno.EPERM)):
        return 'desktop_access_denied'
    if winerror == 231:
        return 'desktop_endpoint_busy'
    return 'desktop_connect_failed'
