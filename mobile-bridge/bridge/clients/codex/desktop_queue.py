"""Queue a plain-text message for an existing local Codex thread."""

import os
import re
import subprocess
import threading
import uuid
from pathlib import Path


_QUEUE_HELP_TIMEOUT = 8
_QUEUE_TIMEOUT = 15
_MAX_TEXT_BYTES = 24 * 1024
# Windows limits a CreateProcess command line to 32,767 UTF-16 code units,
# including its terminating NUL. Leave room for the executable and UUID.
_MAX_COMMAND_LINE_UNITS = 30_000
_THREAD_ID = re.compile(
    r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
    r'[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
)
_QUEUED_ID = re.compile(r'^Queued message ([0-9a-fA-F-]{36}) for thread [^\r\n]+\.$')
_HELP_LOCK = threading.Lock()
_HELP_CACHE = {}
_HELP_CAPABILITY_MARKERS = (
    'Queue a message for an existing session',
    '--thread <THREAD>',
    '--message <TEXT>',
)


class QueueRejected(RuntimeError):
    """The message was definitely rejected before the CLI was launched."""


class QueueUnconfirmed(RuntimeError):
    """The CLI may have submitted the message; the sender must not replay it."""


def _path_identity(executable):
    path = Path(executable)
    if not path.is_absolute():
        raise ValueError('Codex executable must be an absolute path')
    stat = path.stat()
    if not path.is_file():
        raise ValueError('Codex executable is unavailable')
    return str(path.resolve(strict=True)), (
        stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns
    )


def _windows_kwargs():
    if os.name != 'nt':
        return {}
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    return {
        'creationflags': subprocess.CREATE_NO_WINDOW,
        'startupinfo': startup,
    }


def _get_help(identity):
    executable = identity[0]
    try:
        result = subprocess.run(
            [executable, 'queue', '--help'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=_QUEUE_HELP_TIMEOUT,
            check=False,
            **_windows_kwargs(),
        )
    except subprocess.TimeoutExpired:
        return False
    except OSError:
        return False
    if result.returncode != 0:
        return False
    try:
        output = result.stdout.decode('utf-8', errors='strict')
    except (AttributeError, UnicodeError):
        return False
    return all(marker in output for marker in _HELP_CAPABILITY_MARKERS)


def available(executable):
    """Return whether this explicit desktop-bundled CLI supports `queue`."""
    try:
        identity = _path_identity(executable)
    except (OSError, TypeError, ValueError):
        return False
    cache_key = identity
    with _HELP_LOCK:
        cached = _HELP_CACHE.get(cache_key)
        if cached is not None:
            return cached
        result = _get_help(identity)
        # A replaced binary cannot inherit the capability discovered for its
        # predecessor. Remove any stale entries for the same absolute path.
        for old_key in [key for key in _HELP_CACHE if key[0] == identity[0]]:
            _HELP_CACHE.pop(old_key, None)
        _HELP_CACHE[cache_key] = result
        return result


def _validate_request(executable, home, thread_id, text):
    if not isinstance(home, (str, os.PathLike)):
        raise QueueRejected('Codex data directory is unavailable')
    try:
        home = Path(home)
        valid_home = home.is_absolute() and home.is_dir() and '\x00' not in str(home)
    except (OSError, TypeError, ValueError):
        valid_home = False
    if not valid_home:
        raise QueueRejected('Codex data directory is unavailable')
    if not isinstance(thread_id, str) or not _THREAD_ID.fullmatch(thread_id):
        raise QueueRejected('Invalid Codex session identifier')
    if not isinstance(text, str) or not text.strip():
        raise QueueRejected('Message is empty')
    try:
        text_size = len(text.encode('utf-8', errors='strict'))
        if '\x00' in text:
            raise ValueError('null in text')
        line = subprocess.list2cmdline([
            executable, 'queue', '--thread', thread_id,
            '--message=' + text,
        ])
        command_units = len(line.encode('utf-16-le')) // 2 + 1
    except (UnicodeError, ValueError):
        raise QueueRejected('Message encoding is not supported') from None
    if text_size > _MAX_TEXT_BYTES:
        raise QueueRejected('Message exceeds the supported size')
    if command_units > _MAX_COMMAND_LINE_UNITS:
        raise QueueRejected('Message exceeds the Windows command-line limit')
    return home, text


def _queue_environment(home):
    # Queueing is a local thread-store operation. Preserve only the Windows
    # runtime paths and user-profile paths needed by the signed bundled CLI;
    # never pass API keys, proxy credentials, or unrelated application tokens.
    allowed = {
        'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATH',
        'PATHEXT', 'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE',
        'LOCALAPPDATA', 'APPDATA',
    }
    result = {key: value for key, value in os.environ.items()
              if key.upper() in allowed}
    result['CODEX_HOME'] = str(home)
    result['DO_NOT_TRACK'] = '1'
    return result


def enqueue(executable, home, thread_id, text):
    """Queue a message without resuming or switching to another execution host.

    Input validation and process-creation failures are definite rejections.
    Once the CLI process starts, any timeout or failed exit is unconfirmed;
    callers must reconcile the thread before attempting another send.
    """
    try:
        identity = _path_identity(executable)
    except (OSError, TypeError, ValueError):
        raise QueueRejected('Codex executable is unavailable') from None
    if not available(identity[0]):
        raise QueueRejected('This Codex desktop does not support queued messages')
    home, text = _validate_request(identity[0], home, thread_id, text)
    command = [
        identity[0], 'queue', '--thread', thread_id, '--message=' + text,
    ]
    try:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=_QUEUE_TIMEOUT,
            check=False,
            cwd=str(home),
            env=_queue_environment(home),
            **_windows_kwargs(),
        )
    except subprocess.TimeoutExpired:
        raise QueueUnconfirmed('Codex did not confirm the queued message; check the conversation before retrying') from None
    except OSError:
        # Process creation itself failed, so no message reached the CLI.
        raise QueueRejected('Could not start the Codex message queue') from None
    if result.returncode != 0:
        raise QueueUnconfirmed(
            'Codex did not confirm the queued message; check the conversation before retrying'
        )
    try:
        output = result.stdout.decode('utf-8', errors='strict').strip()
    except (AttributeError, UnicodeError):
        raise QueueUnconfirmed(
            'Codex did not confirm the queued message; check the conversation before retrying'
        ) from None
    match = _QUEUED_ID.fullmatch(output)
    if not match:
        raise QueueUnconfirmed(
            'Codex did not confirm the queued message; check the conversation before retrying'
        )
    try:
        queue_id = str(uuid.UUID(match.group(1)))
    except ValueError:
        raise QueueUnconfirmed(
            'Codex did not confirm the queued message; check the conversation before retrying'
        ) from None
    if queue_id != match.group(1).lower() or queue_id == '00000000-0000-0000-0000-000000000000':
        raise QueueUnconfirmed(
            'Codex did not confirm the queued message; check the conversation before retrying'
        )
    return queue_id
