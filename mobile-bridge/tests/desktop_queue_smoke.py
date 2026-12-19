"""Opt-in, isolated smoke test against the installed Codex CLI.

Uses a temporary CODEX_HOME, a synthetic thread and a localhost fake model
endpoint. It never reads the real Codex home or uses credentials or real
conversation identifiers. Run with --codex-exe set to an explicit installed
desktop-bundled CLI path. Add --through-relay to exercise the authenticated
phone API over a loopback relay on Windows. Add --unloaded-thread to restart
the isolated app-server before sending. Direct mode verifies that an unloaded
chat waits until resumed; relay mode verifies that the bridge requests
activation. An isolated callback resumes the synthetic chat in place of
opening a real desktop URL. Neither mode submits a message twice.
"""

import argparse
import asyncio
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from bridge.clients.codex import desktop_queue


class _MockModel(BaseHTTPRequestHandler):
    calls = []
    expected = ''

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        record = {
            'seed': b'desktop-queue-smoke-seed' in body,
            'queued': self.expected.encode('utf-8') in body,
        }
        self.calls.append(record)
        reply = {
            'id': 'resp_' + uuid.uuid4().hex, 'object': 'response',
            'status': 'completed', 'model': 'queue-smoke', 'output': [],
            'usage': {'input_tokens': 1, 'output_tokens': 1, 'total_tokens': 2},
        }
        events = [
            {'type': 'response.created', 'response': {**reply, 'status': 'in_progress'}},
            {'type': 'response.completed', 'response': reply},
        ]
        data = ''.join('data: ' + json.dumps(item) + '\n\n' for item in events).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send_response(404)
        self.end_headers()


async def _submit_through_relay(executable, home, thread_id, text, *, desktop_opener):
    from unittest.mock import patch

    import aiohttp
    from aiohttp.test_utils import TestClient, TestServer

    from bridge.api.httpd import GatewayServer
    from bridge.app.service import Bridge
    from bridge.clients.codex.ipc import IPCConnectionError
    from bridge.features.auth.auth import password_record
    from bridge.features.network.shared_relay import Connector
    from relay.server import COOKIE, STATE, create_app

    data = home / 'queue-smoke'
    unavailable_pipe = r'\\.\pipe\gaoge-queue-smoke-' + uuid.uuid4().hex
    bridge = Bridge(home, data / 'gateway', ipc_path=unavailable_pipe, codex_bin=executable)
    # Never navigate the user's actual desktop during an isolated smoke test.
    bridge._open_desktop = desktop_opener
    try:
        session = bridge.session(thread_id, attach=False)
        with session.condition:
            if session.origin != 'desktop':
                raise RuntimeError('The synthetic chat is not marked as a desktop chat')
            # Simulate the unsupported transport without contacting a real GUI.
            failure = IPCConnectionError('Queue smoke fixture', 'desktop_version_unsupported', retryable=False)
            failure.queue_executable = executable
            session.transport_error = failure
            session.error = str(failure)
            session.changed()

        password = uuid.uuid4().hex
        auth = {'mode': 'password', 'username': 'queue-smoke', 'sessionHours': 1,
                **password_record(password)}
        web_dir = Path(__file__).resolve().parents[1] / 'web'
        with GatewayServer(('127.0.0.1', 0), bridge, {'auth': auth, 'origins': [],
                           'allowedProviders': ['codex']}, web_dir) as gateway:
            app = create_app(data / 'relay', 'http://127.0.0.1:1/mobile', test_http=True, timeout=20)
            async with TestClient(TestServer(app), cookie_jar=aiohttp.DummyCookieJar()) as phone:
                state = app[STATE]
                state.origin = str(phone.make_url('')).rstrip('/')
                state.base_url = state.origin + '/mobile'
                state.host = state.origin.removeprefix('http://')

                async def read(response, expected, operation):
                    if response.status != expected:
                        raise RuntimeError(f'Local phone API {operation} returned {response.status}')
                    return await response.json()

                invitation = state.registry.invite('Queue smoke')['invitation']
                registration = await phone.post('/mobile/relay/register', json={
                    'name': 'Queue smoke', 'invitation': invitation})
                device = await read(registration, 201, 'registration')
                connector = Connector(data, gateway, test_http=True,
                                      config={**device, 'url': state.base_url, 'enabled': True})
                connector.start()
                try:
                    deadline = time.monotonic() + 5
                    while not state.online(device['deviceId']):
                        if time.monotonic() >= deadline:
                            raise RuntimeError('The isolated relay did not connect to the gateway')
                        await asyncio.sleep(.02)
                    scope = '/mobile/d/' + device['deviceId']
                    headers = {'Origin': state.origin}
                    login = await phone.post(scope + '/api/login', headers=headers, json={
                        'username': 'queue-smoke', 'password': password})
                    login_result = await read(login, 200, 'login')
                    headers.update({'Cookie': COOKIE + '=' + login.cookies[COOKIE].value,
                                    'X-CSRF-Token': login_result['csrf']})
                    route = scope + '/api/sessions/' + thread_id
                    page = await read(await phone.get(route + '/timeline', headers=headers), 200, 'timeline')
                    if page['meta'].get('desktopQueueAvailable') is not True or page['meta'].get('connected'):
                        raise RuntimeError('The phone timeline did not advertise the desktop queue')

                    submission_id = str(uuid.uuid4())
                    with patch('bridge.platforms.windows.codex_cdp.running_queue_executable',
                               return_value=executable):
                        accepted = await read(await phone.post(route + '/desktop-queue', headers=headers,
                                              json={'id': submission_id, 'text': text}), 200, 'queue')
                    if accepted.get('status') != 'desktop-queued' or accepted.get('id') != submission_id:
                        raise RuntimeError('The phone queue submission was not accepted')
                    if accepted.get('activationStatus') != 'requested':
                        raise RuntimeError('The phone queue did not request desktop activation')
                    changes = await read(await phone.get(route + '/changes', headers=headers, params={
                        'after': page['sequence'], 'epoch': page['epoch'], 'start': page['before'] or '',
                    }), 200, 'changes')
                    if changes['meta'].get('desktopQueueAvailable') is not True:
                        raise RuntimeError('The phone refresh did not advertise the desktop queue')
                    return bridge.submissions[thread_id + ':' + submission_id]['queueId']
                finally:
                    await asyncio.to_thread(connector.close)
    finally:
        bridge.close()


def _run_smoke(executable, *, through_relay=False, unloaded_thread=False):
    if not desktop_queue.available(executable):
        raise RuntimeError('The selected desktop-bundled Codex CLI lacks queue support')
    home_temp = tempfile.TemporaryDirectory(prefix='gaoge-desktop-queue-home-')
    project_temp = tempfile.TemporaryDirectory(prefix='gaoge-desktop-queue-project-')
    home, project = Path(home_temp.name), Path(project_temp.name)
    inbox = queue.Queue()
    notifications = []
    server = None
    process = None
    token = 'desktop-queue-smoke-' + uuid.uuid4().hex
    activations = []
    _MockModel.calls = []
    _MockModel.expected = token
    try:
        server = ThreadingHTTPServer(('127.0.0.1', 0), _MockModel)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = 'http://127.0.0.1:' + str(server.server_port) + '/v1'
        (home / 'config.toml').write_text(
            'model="queue-smoke"\n'
            'model_provider="queue_smoke"\n'
            'check_for_update_on_startup=false\n'
            '[model_providers.queue_smoke]\n'
            'name="Local queue smoke fixture"\n'
            f'base_url="{base}"\n'
            'wire_api="responses"\n'
            'supports_websockets=false\n'
            '[features]\n'
            'plugins=false\n'
            'remote_plugin=false\n'
            'apps=false\n'
            '[analytics]\n'
            'enabled=false\n',
            encoding='utf-8',
        )
        env = {
            key: value for key, value in os.environ.items()
            if key.upper() in (
                'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATH',
                'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
                'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SYSTEMDRIVE',
                'USERNAME', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA',
            )
        }
        env.update({
            'CODEX_HOME': str(home), 'HTTP_PROXY': base,
            'HTTPS_PROXY': base, 'ALL_PROXY': base,
            'NO_PROXY': '127.0.0.1,localhost',
            'DO_NOT_TRACK': '1', 'CODEX_DISABLE_UPDATE_CHECK': '1',
        })
        kwargs = {}
        if os.name == 'nt':
            kwargs['creationflags'] = subprocess.CREATE_NO_WINDOW
        def read_frames(stream):
            for line in stream:
                try:
                    inbox.put(json.loads(line))
                except (UnicodeDecodeError, ValueError):
                    continue

        def start_service():
            child = subprocess.Popen(
                [str(Path(executable).resolve()), 'app-server', '--listen', 'stdio://'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                cwd=project, env=env, **kwargs,
            )
            threading.Thread(target=read_frames, args=(child.stdout,), daemon=True).start()
            return child

        def stop_service(child):
            child.stdin.close()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
            child.stdout.close()

        process = start_service()
        sequence = 0

        def request(method, params, timeout=20):
            nonlocal sequence
            sequence += 1
            request_id = sequence
            frame = {'method': method, 'id': request_id, 'params': params}
            process.stdin.write((json.dumps(frame) + '\n').encode('utf-8'))
            process.stdin.flush()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                frame = inbox.get(timeout=max(.05, deadline - time.monotonic()))
                if frame.get('id') == request_id and 'method' not in frame:
                    if 'error' in frame:
                        raise RuntimeError('Isolated app-server request failed')
                    return frame.get('result')
                notifications.append(frame)
            raise TimeoutError('Isolated app-server request timed out')

        def completed_turn(timeout=25):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                for index, frame in enumerate(notifications):
                    if frame.get('method') == 'turn/completed':
                        return notifications.pop(index)
                try:
                    notifications.append(inbox.get(timeout=min(1, deadline - time.monotonic())))
                except queue.Empty:
                    pass
            return None

        def initialize():
            request('initialize', {
                'clientInfo': {'name': 'codex_mobile_bridge' if through_relay else 'gaoge_desktop_queue_smoke',
                               'version': '1'},
                'capabilities': {'experimentalApi': True},
            })
            process.stdin.write(b'{"method":"initialized","params":{}}\n')
            process.stdin.flush()

        initialize()
        created = request('thread/start', {
            'cwd': str(project), 'approvalPolicy': 'never',
            'sandbox': 'read-only', 'ephemeral': False,
        })
        thread_id = created['thread']['id']
        request('turn/start', {
            'threadId': thread_id,
            'input': [{'type': 'text', 'text': 'desktop-queue-smoke-seed'}],
        })
        if not completed_turn():
            raise RuntimeError('Synthetic seed turn did not complete')

        if unloaded_thread:
            stop_service(process)
            notifications.clear()
            while not inbox.empty():
                inbox.get_nowait()
            process = start_service()
            initialize()
            loaded = request('thread/loaded/list', {})
            if loaded.get('data') != []:
                raise RuntimeError('The fresh isolated service has a loaded thread')

        def open_synthetic_desktop(requested_id, host):
            if requested_id != thread_id or host != 'local':
                raise RuntimeError('The fixture tried to activate another chat or host')
            activations.append(requested_id)
            if unloaded_thread:
                request('thread/resume', {
                    'threadId': thread_id, 'cwd': str(project),
                    'approvalPolicy': 'never', 'sandbox': 'read-only',
                })

        if through_relay:
            queue_id = asyncio.run(_submit_through_relay(
                executable, home, thread_id, token,
                desktop_opener=open_synthetic_desktop,
            ))
            if activations != [thread_id]:
                raise RuntimeError('The bridge did not activate the synthetic desktop exactly once')
        else:
            queue_id = desktop_queue.enqueue(executable, home, thread_id, token)
        if unloaded_thread and not through_relay:
            if completed_turn(timeout=3) or any(call['queued'] for call in _MockModel.calls):
                raise RuntimeError('An unloaded thread unexpectedly consumed the queued message')
            request('thread/resume', {
                'threadId': thread_id, 'cwd': str(project),
                'approvalPolicy': 'never', 'sandbox': 'read-only',
            })
        queued_turn = completed_turn()
        if not queued_turn:
            raise RuntimeError('The isolated service did not consume the queued message')
        state = request('thread/read', {'threadId': thread_id, 'includeTurns': True})
        if (len(state['thread']['turns']) < 2
                or token not in json.dumps(state['thread']['turns'])
                or sum(call['queued'] for call in _MockModel.calls) != 1):
            raise RuntimeError('The isolated model did not receive the queued message exactly once')
        return {
            'passed': True, 'transport': 'desktop app-server queue',
            'syntheticThread': True, 'localhostModelOnly': True,
            'queueIdReturned': bool(queue_id),
            'activeServiceConsumedMessage': True,
            'unloadedThreadRequiredResume': unloaded_thread,
            'bridgeRequestedDesktopActivation': bool(activations),
            'realDesktopNavigationTested': False,
            'phoneApiThroughLocalRelay': through_relay,
            'phoneOrRealConversationAccessed': False,
        }
    finally:
        if process is not None:
            stop_service(process)
        if server is not None:
            server.shutdown()
            server.server_close()
        project_temp.cleanup()
        home_temp.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex-exe', required=True,
                        help='Absolute path to the installed desktop-bundled codex.exe')
    parser.add_argument('--through-relay', action='store_true',
                        help='Submit via the authenticated phone API on a loopback relay (Windows)')
    parser.add_argument('--unloaded-thread', action='store_true',
                        help='Start with an unloaded chat and test queue consumption after activation')
    args = parser.parse_args()
    if args.through_relay and os.name != 'nt':
        parser.error('--through-relay requires Windows')
    try:
        result = _run_smoke(args.codex_exe, through_relay=args.through_relay,
                            unloaded_thread=args.unloaded_thread)
    except Exception:
        print(json.dumps({'passed': False, 'reason': 'Isolated Codex queue smoke test failed'}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
