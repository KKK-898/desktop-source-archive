"""Discover an already enabled Codex debugger without opening ports or apps.

Only reviewed builds or recognized Store renderer contracts are eligible. A configuration is usable in this
process only after discovery has established its registration and identity.
Subsequent checks use native process/TCP APIs, without rerunning PowerShell.
"""
import ctypes
from functools import lru_cache
import hashlib
import json
import os
import re
import socket
import struct
import subprocess
import threading
from pathlib import Path

from bridge.desktop_compatibility import BUILDS, DEFAULT_VERSION, REVIEWED_DESKTOP_VERSIONS

from .discovery_ext import _package_entries, registered_candidates, windows_installations
from .codex_renderer import recognize_renderer


AUDITED_VERSION = DEFAULT_VERSION
_PROOFS = {}
_REJECTED = set()
_PROOF_LOCK = threading.Lock()
_PROCESS_SCRIPT = r'''
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
@(Get-CimInstance Win32_Process -Filter "Name = 'Codex.exe' OR Name = 'ChatGPT.exe'" |
    Select-Object ProcessId,SessionId,ExecutablePath,CommandLine) |
    ConvertTo-Json -Compress -Depth 3
'''


def _unavailable(message, code='desktop_debug_unavailable'):
    return {'error': message, 'code': code}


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


def _registered_msix_root(executable, *, store_only=False):
    """Return only the MSIX root whose visible manifest entry names this GUI."""
    try:
        executable = Path(executable).resolve(strict=True)
        matches = set()
        for row in _package_entries_from_inventory(windows_installations(), store_only=store_only):
            folder, candidate = row
            if candidate.resolve(strict=True) == executable:
                matches.add(folder.resolve(strict=True))
        return next(iter(matches)) if len(matches) == 1 else None
    except (OSError, ValueError):
        return None


def _package_entries_from_inventory(inventory, *, store_only=False):
    packages = inventory.get('packages', [])
    if isinstance(packages, dict):
        packages = [packages]
    for row in packages if isinstance(packages, list) else []:
        if not isinstance(row, dict) or str(row.get('Name', '')).casefold() != 'openai.codex':
            continue
        if store_only and (row.get('PackageFamilyName') != 'OpenAI.Codex_2p2nqsd0c76g0'
                           or row.get('PackageSignature') != 'Store'
                           or row.get('IsDevelopmentMode') is not False):
            continue
        location = row.get('InstallLocation')
        if not isinstance(location, str) or not Path(location).is_absolute():
            continue
        folder = Path(location)
        for candidate, _ in _package_entries(folder, ('Codex.exe', 'ChatGPT.exe')):
            yield folder, candidate


def _queue_executable_for_registered_gui(executable):
    root = _registered_msix_root(executable)
    if root is None:
        return None
    try:
        gui = Path(executable).resolve(strict=True)
        candidate = (gui.parent/'resources/codex.exe').resolve(strict=True)
        if (candidate.name.casefold() != 'codex.exe' or not candidate.is_file()
                or not candidate.is_relative_to(root)):
            return None
        return str(candidate)
    except (OSError, ValueError):
        return None


def _with_queue_candidate(result, executable):
    # Only discovery belongs in the platform layer. The connection client
    # checks the bundled CLI's queue capability before offering this fallback.
    candidate = _queue_executable_for_registered_gui(executable)
    if candidate:
        result['queueExecutable'] = candidate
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
        return metadata.get('version') if isinstance(metadata, dict) else None


def _file_identity(executable, version=None):
    paths = (Path(executable), Path(executable).parent/'resources/app.asar')
    # Recent desktops ship renderer code separately. Bind that file as well;
    # replacing/removing it must retire an already discovered adapter.
    webview = Path(executable).parent/'resources/webview.asar'
    if BUILDS.get(version, {}).get('renderer') or webview.exists():
        paths += (webview,)
    return tuple((s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                 for s in (path.stat() for path in paths))


@lru_cache(maxsize=8)
def _renderer_hash(path, identity):
    # The file identity is part of the cache key; verification checks it again.
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _profile(executable, version, files, *, allow_local=True):
    if version in BUILDS:
        return BUILDS[version]
    if len(files) != 3:
        return None
    digest = _renderer_hash(Path(executable).parent/'resources/webview.asar', files[-1])
    for profile in BUILDS.values():
        if profile['renderer'] == digest:
            return profile
    from bridge.desktop_catalog import signed_profile
    signed = signed_profile(version, digest)
    if signed or not allow_local:
        return signed
    # A new fingerprint only qualifies via the exact visible application of
    # the registered production Store package, never a portable lookalike.
    root = _registered_msix_root(executable, store_only=True)
    renderer = Path(executable).parent/'resources/webview.asar'
    if root is None or not renderer.resolve(strict=True).is_relative_to(root):
        return None
    return recognize_renderer(renderer, files[-1], digest)


def _rejected(profile, pid, identity):
    if not profile or 'layout' not in profile:
        return False
    with _PROOF_LOCK:
        return (pid, identity, profile['renderer']) in _REJECTED


def reject_desktop_contract(config):
    """Retire an automatic match only after a read-only compatibility failure."""
    if not verify_codex_cdp(config) or 'layout' not in (config.get('profile') or {}):
        return False
    with _PROOF_LOCK:
        if len(_REJECTED) >= 32:
            _REJECTED.clear()
        _REJECTED.add((config['pid'], config['processIdentity'], config['profile']['renderer']))
    return True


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
    if not isinstance(config, dict) or not isinstance(config.get('version'), str):
        raise ValueError('untrusted configuration')
    pid, port, identity = config.get('pid'), config.get('port'), config.get('processIdentity')
    if (type(pid) is not int or pid <= 0 or type(port) is not int or not 0 < port < 65536
            or not isinstance(identity, str) or not identity.isascii() or not identity.isdecimal()
            or int(identity) <= 0):
        raise ValueError('invalid configuration')
    return (pid, port, _canonical(config['executable']), identity, config['version'],
            json.dumps(config.get('profile'), sort_keys=True))


def discover_codex_cdp():
    """Return trusted config, an actionable error, or None if no GUI is registered."""
    if os.name != 'nt':
        return None
    try:
        registered = _registered_executables()
        if not registered:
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
            if executable not in registered:
                continue
            args = _command_line_args(row.get('CommandLine'))
            if _is_main(args):
                mains.append((row, executable, args))
        if len(mains) != 1:
            message = ('检测到多个 Codex 主进程，无法确定会话所属窗口。' if mains else
                       '未找到当前桌面会话中可用的 Codex 主进程。')
            return _unavailable(message + '请通过高阁启动或重启 Codex 后重试。')
        row, executable, args = mains[0]
        # With multiple installations, only the running GUI determines compatibility.
        try:
            version = _version(executable)
        except (OSError, ValueError, KeyError, TypeError):
            version = None
        if not isinstance(version, str) or not re.fullmatch(r'[0-9]{1,10}(?:\.[0-9]{1,10}){2,3}', version):
            return _unavailable('无法识别正在运行的 Codex 桌面版本，暂时无法确认手机组件是否兼容。'
                                '请在高阁「连接手机」中检查组件更新。', 'desktop_version_unknown')
        files = _file_identity(executable, version)
        profile = _profile(executable, version, files)
        port = _debug_port(args)
        if profile is None:
            result = _unavailable(f'手机连接组件尚未适配当前 Codex 桌面版本 {version}。'
                                  '请在高阁「连接手机」中检查组件更新。',
                                  'desktop_version_unsupported')
            return _with_queue_candidate(result, executable)
        if port is None:
            return _with_queue_candidate(_unavailable(
                '当前 Codex 未开启桌面连接端口。请保存任务后，通过高阁「重启 ChatGPT」，'
                '再在手机点「重新连接」，恢复模型选择、附件和实时聊天。',
                'desktop_debug_not_enabled'), executable)
        pid = row['ProcessId']
        if type(pid) is not int or pid <= 0:
            raise ValueError('invalid process identity')
        process = _native_process(pid)
        if process['executable'] != executable or process['sessionId'] != session:
            raise ValueError('process identity changed')
        if not _owns_port(_listeners(), pid, port):
            return _unavailable('Codex 桌面连接端口尚未就绪或归属不符，请通过高阁重启 Codex 后重试。')
        if (_native_process(pid) != process or _version(executable) != version
                or _file_identity(executable, version) != files):
            raise ValueError('desktop changed during discovery')
        if _rejected(profile, pid, process['processIdentity']):
            reason = ('无法确认当前 Codex 桌面的消息发送接口'
                      if profile['features']['send'] is False else '当前 Codex 桌面接口未通过兼容检查')
            return _with_queue_candidate(_unavailable(
                reason + '，请在高阁检查组件更新。',
                'desktop_version_unsupported'), executable)
        config = {'port': port, 'executable': executable, 'pid': pid,
                  'version': version, 'processIdentity': process['processIdentity']}
        if version not in BUILDS:
            config['profile'] = json.loads(json.dumps(profile))
        key = _config_key(config)
        with _PROOF_LOCK:
            if len(_PROOFS) >= 64:
                _PROOFS.clear()
            _PROOFS[key] = (session, files)
        return config
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # Never return subprocess output, command lines, profile paths or tokens.
        return _unavailable('无法核验 Codex 桌面连接信息，请通过高阁启动或重启 Codex 后重试。')


def running_queue_executable():
    """Revalidate an unsupported or debugger-disabled MSIX GUI for text queueing."""
    if os.name != 'nt':
        return None
    try:
        registered = _registered_executables()
        if not registered:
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
            if executable not in registered:
                continue
            args = _command_line_args(row.get('CommandLine'))
            if _is_main(args):
                mains.append((row, executable, args))
        if len(mains) != 1:
            return None
        row, executable, args = mains[0]
        version = _version(executable)
        if not isinstance(version, str) or not re.fullmatch(
                r'[0-9]{1,10}(?:\.[0-9]{1,10}){2,3}', version):
            return None
        files = _file_identity(executable, version)
        port = _debug_port(args)
        profile = _profile(executable, version, files) if port is not None else None
        if profile and 'layout' not in profile:
            return None
        pid = row.get('ProcessId')
        if type(pid) is not int or pid <= 0:
            return None
        process = _native_process(pid)
        if process['executable'] != executable or process['sessionId'] != session:
            return None
        if profile and (not _rejected(profile, pid, process['processIdentity'])
                        or not _owns_port(_listeners(), pid, port)):
            return None
        queue_executable = _queue_executable_for_registered_gui(executable)
        if (not queue_executable or _file_identity(executable, version) != files
                or _native_process(pid) != process or _current_session() != session
                or _version(executable) != version):
            return None
        return queue_executable
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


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
        pid, port, executable, identity, version, _ = key
        session, files = proof
        process = _native_process(pid)
        profile = config.get('profile') or {}
        valid = (session == _current_session()
                 and process == {'executable': executable, 'processIdentity': identity, 'sessionId': session}
                 and files == _file_identity(executable, version)
                 and (version in BUILDS or 'layout' in profile
                      or _profile(executable, version, files, allow_local=False) == profile)
                 and not _rejected(profile, pid, identity)
                 and _owns_port(_listeners(), pid, port))
        if valid:
            return True
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if key is not None:
        with _PROOF_LOCK:
            _PROOFS.pop(key, None)
    return False
