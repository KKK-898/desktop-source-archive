"""Discover an already enabled Codex debugger without opening ports or apps.

Only the audited desktop build is eligible. A configuration is usable in this
process only after discovery has established its registration and identity.
Subsequent checks use native process/TCP APIs, without rerunning PowerShell.
"""
import ctypes
import json
import os
import socket
import struct
import subprocess
import threading
from pathlib import Path

from .discovery_ext import _package_entries, registered_candidates, windows_installations


AUDITED_VERSION = '26.1120.50957'
_PROOFS = {}
_PROOF_LOCK = threading.Lock()
_PROCESS_SCRIPT = r'''
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
@(Get-CimInstance Win32_Process -Filter "Name = 'Codex.exe' OR Name = 'ChatGPT.exe'" |
    Select-Object ProcessId,SessionId,ExecutablePath,CommandLine) |
    ConvertTo-Json -Compress -Depth 3
'''


def _unavailable(message):
    return {'error': message, 'code': 'desktop_debug_unavailable'}


def _canonical(value):
    path = Path(value)
    if not path.is_absolute():
        raise ValueError('absolute executable required')
    return os.path.normcase(str(path.resolve(strict=True)))


def _registered_executables():
    inventory = windows_installations()
    # A running executable alone is not registration evidence. Store packages
    # must name this exact visible GUI in their manifest, not an adjacent shim.
    packages = inventory.get('packages', [])
    if isinstance(packages, dict):
        packages = [packages]
    candidates = []
    for row in packages if isinstance(packages, list) else []:
        if not isinstance(row, dict) or str(row.get('Name', '')).casefold() != 'openai.codex':
            continue
        location = row.get('InstallLocation')
        if isinstance(location, str) and Path(location).is_absolute():
            candidates.extend(path for path, _ in _package_entries(
                Path(location), ('Codex.exe', 'ChatGPT.exe')))
    other = {**inventory, 'packages': [], 'processes': []}
    candidates.extend(Path(row['executable']) for row in registered_candidates('codex', other))
    result = set()
    for path in candidates:
        try:
            if path.is_file() and path.name.casefold() in ('codex.exe', 'chatgpt.exe'):
                result.add(_canonical(path))
        except (OSError, ValueError):
            continue
    return result


def _version(executable):
    # Read only bounded public package metadata. Do not unpack application code.
    archive = Path(executable).parent/'resources/app.asar'
    with archive.open('rb') as stream:
        header = stream.read(16)
        if len(header) != 16:
            raise ValueError('invalid archive header')
        _, header_size, _, json_size = struct.unpack('<4I', header)
        if not 0 < json_size <= 16 * 1024 * 1024 or not json_size <= header_size <= 32 * 1024 * 1024:
            raise ValueError('invalid archive index')
        entry = json.loads(stream.read(json_size))['files']['package.json']
        size, offset = entry['size'], int(entry['offset'])
        if entry.get('unpacked') or type(size) is not int or not 0 < size <= 1024 * 1024 or offset < 0:
            raise ValueError('invalid package metadata')
        stream.seek(8 + header_size + offset)
        metadata = json.loads(stream.read(size))
        return metadata.get('version')


def _file_identity(executable):
    paths = (Path(executable), Path(executable).parent/'resources/app.asar')
    return tuple((s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                 for s in (path.stat() for path in paths))


def _processes():
    result = subprocess.run(
        ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', _PROCESS_SCRIPT],
        capture_output=True, text=True, encoding='utf-8', timeout=12,
        creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise OSError('process inventory unavailable')
    value = json.loads(result.stdout) if result.stdout.strip() else []
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError('invalid process inventory')
    return value


def _command_line_args(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 32768:
        raise ValueError('process arguments unavailable')
    shell = ctypes.WinDLL('shell32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    shell.CommandLineToArgvW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_int)]
    shell.CommandLineToArgvW.restype = ctypes.POINTER(ctypes.c_wchar_p)
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    count = ctypes.c_int()
    pointer = shell.CommandLineToArgvW(value, ctypes.byref(count))
    if not pointer:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return [pointer[index] for index in range(count.value)]
    finally:
        kernel.LocalFree(pointer)


def _switches(args):
    for arg in args[1:]:
        if arg == '--':
            return
        for prefix in ('--', '-', '/'):
            if arg.startswith(prefix):
                name, _, value = arg[len(prefix):].partition('=')
                yield name.casefold(), value, arg
                break


def _is_main(args):
    return not any(name in ('type', 'utility-sub-type') for name, _, _ in _switches(args))


def _debug_port(args):
    switches = list(_switches(args))
    if any(name in ('remote-debugging-pipe', 'remote-debugging-socket-name')
           for name, _, _ in switches):
        raise ValueError('unsupported debugger transport')
    addresses = [value for name, value, _ in switches if name == 'remote-debugging-address']
    if addresses and addresses != ['127.0.0.1']:
        raise ValueError('unsupported debugger address')
    ports = [arg for name, _, arg in switches if name == 'remote-debugging-port']
    if not ports:
        return None
    if len(ports) != 1:
        raise ValueError('ambiguous debugger port')
    flag = ports[0]
    if flag == '--remote-debugging-port':
        index = args.index(flag)
        value = args[index + 1] if index + 1 < len(args) else ''
    elif flag.startswith('--remote-debugging-port='):
        value = flag.split('=', 1)[1]
    else:
        raise ValueError('unsupported debugger flag')
    if not value.isascii() or not value.isdecimal() or not 0 < int(value) < 65536:
        raise ValueError('invalid debugger port')
    return int(value)


def _current_session():
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.ProcessIdToSessionId.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
    kernel.ProcessIdToSessionId.restype = ctypes.c_int
    session = ctypes.c_uint32()
    if not kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)):
        raise ctypes.WinError(ctypes.get_last_error())
    return session.value


def _native_process(pid):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel.QueryFullProcessImageNameW.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
    kernel.QueryFullProcessImageNameW.restype = ctypes.c_int
    kernel.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(ctypes.c_uint64)] * 4
    kernel.GetProcessTimes.restype = ctypes.c_int
    kernel.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    kernel.GetExitCodeProcess.restype = ctypes.c_int
    kernel.ProcessIdToSessionId.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
    kernel.ProcessIdToSessionId.restype = ctypes.c_int
    handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        path, size = ctypes.create_unicode_buffer(32768), ctypes.c_uint32(32768)
        times = [ctypes.c_uint64() for _ in range(4)]
        session, exit_code = ctypes.c_uint32(), ctypes.c_uint32()
        if (not kernel.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size))
                or not kernel.GetProcessTimes(handle, *(ctypes.byref(value) for value in times))
                or not kernel.ProcessIdToSessionId(pid, ctypes.byref(session))
                or not kernel.GetExitCodeProcess(handle, ctypes.byref(exit_code))
                or exit_code.value != 259):
            raise OSError('process identity unavailable')
        return {'executable': _canonical(path.value), 'processIdentity': str(times[0].value),
                'sessionId': session.value}
    finally:
        kernel.CloseHandle(handle)


def _listeners():
    library = ctypes.WinDLL('iphlpapi', use_last_error=True)
    library.GetExtendedTcpTable.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_int,
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32]
    library.GetExtendedTcpTable.restype = ctypes.c_uint32
    size = ctypes.c_uint32()
    for _ in range(3):
        buffer = ctypes.create_string_buffer(size.value) if size.value else None
        status = library.GetExtendedTcpTable(buffer, ctypes.byref(size), False, 2, 3, 0)
        if status == 122 and 0 < size.value <= 16 * 1024 * 1024:
            continue
        if status != 0 or buffer is None:
            raise OSError('TCP ownership unavailable')
        raw = buffer.raw
        count, = struct.unpack_from('<I', raw)
        if 4 + count * 24 > len(raw):
            raise ValueError('invalid TCP table')
        rows = []
        for index in range(count):
            state, address, port, _, _, pid = struct.unpack_from('<6I', raw, 4 + index * 24)
            if state == 2:
                rows.append((socket.inet_ntoa(struct.pack('<I', address)),
                             socket.ntohs(port & 65535), pid))
        return rows
    raise OSError('TCP ownership changed')


def _owns_port(listeners, pid, port):
    # Our client uses IPv4 loopback. A wildcard listener or another owner fails
    # closed even when a same-numbered port was left in a previous launch marker.
    rows = [(address, owner) for address, local_port, owner in listeners
            if local_port == port and address in ('127.0.0.1', '0.0.0.0')]
    return rows == [('127.0.0.1', pid)]


def _config_key(config):
    if not isinstance(config, dict) or config.get('version') != AUDITED_VERSION:
        raise ValueError('untrusted configuration')
    pid, port, identity = config.get('pid'), config.get('port'), config.get('processIdentity')
    if (type(pid) is not int or pid <= 0 or type(port) is not int or not 0 < port < 65536
            or not isinstance(identity, str) or not identity.isascii() or not identity.isdecimal()
            or int(identity) <= 0):
        raise ValueError('invalid configuration')
    return pid, port, _canonical(config['executable']), identity, AUDITED_VERSION


def discover_codex_cdp():
    """Return trusted config, a safe actionable error, or None for unaudited builds."""
    if os.name != 'nt':
        return None
    try:
        known = set()
        for executable in _registered_executables():
            try:
                if _version(executable) == AUDITED_VERSION:
                    known.add(executable)
            except (OSError, ValueError, KeyError, TypeError):
                continue
        if not known:
            return None
        session = _current_session()
        mains = []
        for row in _processes():
            if row.get('SessionId') != session or not row.get('ExecutablePath'):
                continue
            try:
                executable = _canonical(row['ExecutablePath'])
            except (OSError, ValueError):
                continue
            if executable not in known:
                continue
            args = _command_line_args(row.get('CommandLine'))
            if _is_main(args):
                mains.append((row, executable, args))
        if len(mains) != 1:
            message = ('检测到多个 Codex 主进程，无法确定会话所属窗口。' if mains else
                       '未找到当前桌面会话中可用的 Codex 主进程。')
            return _unavailable(message + '请通过高阁启动或重启 Codex 后重试。')
        row, executable, args = mains[0]
        port = _debug_port(args)
        if port is None:
            return _unavailable('当前 Codex 未开启桌面连接端口，请通过高阁启动或重启 Codex 后重试。')
        pid = row['ProcessId']
        if type(pid) is not int or pid <= 0:
            raise ValueError('invalid process identity')
        process = _native_process(pid)
        if process['executable'] != executable or process['sessionId'] != session:
            raise ValueError('process identity changed')
        if not _owns_port(_listeners(), pid, port):
            return _unavailable('Codex 桌面连接端口尚未就绪或归属不符，请通过高阁重启 Codex 后重试。')
        files = _file_identity(executable)
        if _native_process(pid) != process or _version(executable) != AUDITED_VERSION:
            raise ValueError('desktop changed during discovery')
        config = {'port': port, 'executable': executable, 'pid': pid,
                  'version': AUDITED_VERSION, 'processIdentity': process['processIdentity']}
        key = _config_key(config)
        with _PROOF_LOCK:
            if len(_PROOFS) >= 64:
                _PROOFS.clear()
            _PROOFS[key] = (session, files)
        return config
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # Never return subprocess output, command lines, profile paths or tokens.
        return _unavailable('无法核验 Codex 桌面连接信息，请通过高阁启动或重启 Codex 后重试。')


def verify_codex_cdp(config):
    """Recheck discovery provenance, live identity, session and socket ownership."""
    if os.name != 'nt':
        return False
    key = None
    try:
        key = _config_key(config)
        with _PROOF_LOCK:
            proof = _PROOFS.get(key)
        if proof is None:
            return False
        pid, port, executable, identity, _ = key
        session, files = proof
        process = _native_process(pid)
        valid = (session == _current_session()
                 and process == {'executable': executable, 'processIdentity': identity, 'sessionId': session}
                 and files == _file_identity(executable)
                 and _owns_port(_listeners(), pid, port))
        if valid:
            return True
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if key is not None:
        with _PROOF_LOCK:
            _PROOFS.pop(key, None)
    return False
