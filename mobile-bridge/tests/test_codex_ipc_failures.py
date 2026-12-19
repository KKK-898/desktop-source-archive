"""Connection-stage regressions; every transport is in memory or mocked."""
import errno
import threading
import unittest
import uuid
from unittest.mock import Mock, patch

from bridge.clients.codex.ipc import DesktopIPC, IPCConnectionError, IPCError
from bridge.clients.codex.transport import connection_failure_code
from test_codex_desktop_protocol import bridge_fixture, session_fixture, snapshot


def windows_error(code):
    error = OSError()
    error.winerror = code
    return error


class TransportFailureTests(unittest.TestCase):
    def test_missing_endpoint_does_not_claim_the_desktop_is_running_or_removed(self):
        ipc = DesktopIPC('fixture')
        with patch('bridge.clients.codex.ipc.connect_stream', side_effect=FileNotFoundError(errno.ENOENT, 'fixture')):
            with self.assertRaises(IPCConnectionError) as raised:
                ipc.connect()
        error = raised.exception
        self.assertEqual(error.code, 'desktop_endpoint_missing')
        self.assertEqual(error.stage, 'connect')
        self.assertIn('请确认 Codex 已运行', str(error))
        self.assertIn('如果已经运行', str(error))
        self.assertIn('可能未提供', str(error))
        self.assertFalse(error.retryable)
        self.assertIsInstance(error.__cause__, FileNotFoundError)
        self.assertEqual(error.os_error, errno.ENOENT)

    def test_native_codes_distinguish_missing_permissions_busy_and_other(self):
        for error, expected in (
                (windows_error(2), 'desktop_endpoint_missing'),
                (windows_error(3), 'desktop_endpoint_missing'),
                (windows_error(5), 'desktop_access_denied'),
                (windows_error(231), 'desktop_endpoint_busy'),
                (windows_error(53), 'desktop_connect_failed'),
                (PermissionError(errno.EACCES, 'fixture'), 'desktop_access_denied'),
                (OSError(errno.EPERM, 'fixture'), 'desktop_access_denied'),
                (ConnectionRefusedError(errno.ECONNREFUSED, 'fixture'), 'desktop_connect_failed')):
            with self.subTest(expected=expected, error=error):
                self.assertEqual(connection_failure_code(error), expected)
                ipc = DesktopIPC('fixture')
                with patch('bridge.clients.codex.ipc.connect_stream', side_effect=error):
                    with self.assertRaises(IPCConnectionError) as raised:
                        ipc.connect()
                self.assertEqual(raised.exception.code, expected)
                self.assertIs(raised.exception.__cause__, error)

    def test_missing_endpoint_stays_paused_until_explicit_retry_then_can_connect(self):
        ipc = DesktopIPC('fixture')
        stream = Mock()
        with patch('bridge.clients.codex.ipc.connect_stream',
                   side_effect=[windows_error(2), stream]) as connect, \
                patch('bridge.clients.codex.ipc.threading.Thread'), \
                patch.object(ipc, 'request', return_value={'result': {'clientId': 'client'}}):
            for _ in range(3):
                with self.assertRaises(IPCConnectionError):
                    ipc.connect()
            self.assertEqual(connect.call_count, 1)
            ipc.allow_retry()
            ipc.connect()
            self.assertEqual(connect.call_count, 2)
            self.assertEqual(ipc.client_id, 'client')
            self.assertIsNone(ipc.connection_error)

    def test_transient_failure_has_backoff_without_disabling_later_recovery(self):
        ipc = DesktopIPC('fixture')
        with patch('bridge.clients.codex.ipc.connect_stream', side_effect=windows_error(231)) as connect:
            for _ in range(3):
                with self.assertRaises(IPCConnectionError) as raised:
                    ipc.connect()
                self.assertTrue(raised.exception.retryable)
            self.assertEqual(connect.call_count, 1)
            ipc.retry_at = 0
            with self.assertRaises(IPCConnectionError):
                ipc.connect()
            self.assertEqual(connect.call_count, 2)

    def test_handshake_failure_is_not_misreported_as_a_missing_endpoint(self):
        ipc = DesktopIPC('fixture')
        stream = Mock()
        with patch('bridge.clients.codex.ipc.connect_stream', return_value=stream), \
                patch('bridge.clients.codex.ipc.threading.Thread'), \
                patch.object(ipc, 'request', side_effect=IPCError('unsupported initialization')):
            with self.assertRaises(IPCConnectionError) as raised:
                ipc.connect()
        self.assertEqual(raised.exception.code, 'desktop_handshake_failed')
        self.assertEqual(raised.exception.stage, 'initialize')
        self.assertIn('初始化连接失败', str(raised.exception))
        stream.close.assert_called_once()


class ActivationFailureTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bridge_fixture()
        self.session = session_fixture(self.bridge)
        self.bridge.session = Mock(return_value=self.session)
        self.bridge.ipc = DesktopIPC('fixture', self.bridge._event, self.bridge._disconnected)

    def wait_for_probe(self):
        with self.session.condition:
            self.assertTrue(self.session.condition.wait_for(
                lambda: not self.session.connecting and not self.session.owner_probe_inflight, timeout=1))

    def test_missing_endpoint_is_preserved_and_does_not_navigate_or_retry_in_background(self):
        with patch('bridge.clients.codex.ipc.connect_stream', side_effect=windows_error(2)) as connect, \
                patch('bridge.app.service.open_in_desktop') as navigate:
            with self.assertRaises(IPCConnectionError) as raised:
                self.bridge.activate('chat')
            self.wait_for_probe()
            error = raised.exception
            self.assertEqual(error.code, 'desktop_endpoint_missing')
            self.assertEqual(self.session.error, str(error))
            self.assertFalse(self.session.activating)
            self.assertEqual(self.session.view()['connectionErrorCode'], error.code)
            self.assertFalse(self.session.view()['connectionRetryable'])
            for _ in range(3):
                self.bridge._refresh_async(self.session)
                self.bridge._refresh_async(self.session, force=True)
                self.bridge._attach(self.session)
            self.assertEqual(connect.call_count, 1)
            navigate.assert_not_called()

    def test_explicit_retry_rechecks_endpoint_and_a_live_snapshot_clears_failure(self):
        with patch('bridge.clients.codex.ipc.connect_stream', side_effect=windows_error(5)) as connect, \
                patch('bridge.app.service.open_in_desktop') as navigate:
            for attempt in range(2):
                with self.assertRaises(IPCConnectionError):
                    self.bridge.activate('chat')
                self.wait_for_probe()
                self.assertEqual(connect.call_count, attempt + 1)
            navigate.assert_not_called()
        with patch.object(self.bridge.ipc, 'connect'), \
                patch.object(self.bridge.ipc, 'follow', side_effect=lambda *args, **kwargs: self.bridge._event(snapshot())):
            self.bridge.activate('chat')
            self.wait_for_probe()
        self.assertTrue(self.session.connected)
        self.assertIsNone(self.session.error)
        self.assertIsNone(self.session.transport_error)
        self.assertNotIn('connectionErrorCode', self.session.view())

    def test_an_available_transport_still_activates_a_cold_chat(self):
        with patch.object(self.bridge.ipc, 'connect'), \
                patch.object(self.bridge.ipc, 'follow'), \
                patch('bridge.app.service.open_in_desktop',
                      side_effect=lambda *args: self.bridge._event(snapshot())) as navigate:
            self.bridge.activate('chat')
        self.assertTrue(self.session.connected)
        navigate.assert_called_once_with('chat', 'local')

    def test_generic_disconnect_does_not_replace_a_detailed_connection_failure(self):
        error = IPCConnectionError('fixture denied', 'desktop_access_denied', retryable=False)
        self.session.transport_error = error
        self.session.error = str(error)
        self.bridge._disconnected()
        self.assertEqual(self.session.error, str(error))
        self.assertEqual(self.session.view()['connectionErrorCode'], error.code)

    def test_failure_after_opening_a_cold_chat_retains_the_transport_cause(self):
        error = IPCConnectionError('fixture denied after navigation', 'desktop_access_denied', retryable=False)
        original_attach = self.bridge._attach
        def quick_attach(session):
            original_attach(session, timeout=.001)
        with patch.object(self.bridge, '_attach', side_effect=quick_attach), \
                patch.object(self.bridge.ipc, 'connect', side_effect=[None, error]), \
                patch.object(self.bridge.ipc, 'follow'), \
                patch('bridge.app.service.open_in_desktop') as navigate:
            with self.assertRaises(IPCConnectionError) as raised:
                self.bridge.activate('chat')
            self.wait_for_probe()
        self.assertIs(raised.exception, error)
        self.assertEqual(self.session.error, str(error))
        navigate.assert_called_once_with('chat', 'local')

    def test_create_failure_precedes_persistence_or_runtime_start(self):
        self.bridge.create_lock = threading.Lock()
        self.bridge.creations = {}
        self.bridge.hosts = Mock()
        self.bridge.hosts.projects.return_value = []
        self.bridge._save_creations = Mock()
        with patch('bridge.clients.codex.ipc.connect_stream', side_effect=windows_error(2)), \
                patch('bridge.app.service.create_empty') as create, \
                patch('bridge.app.service.open_in_desktop') as navigate:
            with self.assertRaises(IPCConnectionError):
                self.bridge.create_chat('local|independent', 'New chat', str(uuid.uuid4()))
        self.assertEqual(self.bridge.creations, {})
        self.bridge._save_creations.assert_not_called()
        create.assert_not_called()
        navigate.assert_not_called()

    def test_unsupported_desktop_can_create_a_chat_when_its_verified_queue_is_available(self):
        self.bridge.create_lock = threading.Lock()
        self.bridge.creations = {}
        self.bridge.hosts = Mock()
        self.bridge.hosts.projects.return_value = []
        self.bridge._save_creations = Mock()
        self.bridge.codex_home = '/fixture/codex-home'
        self.bridge.data_dir = '/fixture/data'
        self.bridge.catalog_reader = Mock(executable='/fixture/other-codex.exe')
        self.bridge.store = object()
        self.bridge.for_host = Mock(return_value=self.bridge)
        thread_id = str(uuid.uuid4())
        error = IPCConnectionError('fixture unsupported desktop', 'desktop_version_unsupported',
                                   retryable=False)
        error.queue_executable = '/fixture/codex.exe'
        self.bridge.ipc = Mock()
        self.bridge.ipc.connect.side_effect = error

        with patch('bridge.app.service._unsupported_desktop_create_queue',
                   return_value=error.queue_executable) as fallback, \
                patch('bridge.app.service.independent_directory',
                      return_value='/fixture/independent-chat') as directory, \
                patch('bridge.app.service.create_empty', return_value=thread_id) as create, \
                patch('bridge.app.service.open_in_desktop') as navigate:
            result = self.bridge.create_chat('local|independent', 'New chat', str(uuid.uuid4()))

        fallback.assert_called_once_with(error, 'local')
        directory.assert_called_once_with('/fixture/data', next(iter(self.bridge.creations)))
        create.assert_called_once_with('/fixture/codex.exe', '/fixture/codex-home',
                                       '/fixture/independent-chat', 'New chat')
        navigate.assert_called_once_with(thread_id, 'local')
        self.assertEqual(result, {'id': thread_id, 'host': 'local', 'opened': True,
                                  'message': '已创建，正在连接桌面 App'})
        self.bridge._save_creations.assert_called()

    def test_unsupported_desktop_without_a_verified_queue_still_fails_before_creation(self):
        self.bridge.create_lock = threading.Lock()
        self.bridge.creations = {}
        self.bridge.hosts = Mock()
        self.bridge.hosts.projects.return_value = []
        self.bridge._save_creations = Mock()
        error = IPCConnectionError('fixture unsupported desktop', 'desktop_version_unsupported',
                                   retryable=False)
        error.queue_executable = '/fixture/codex.exe'
        self.bridge.ipc = Mock()
        self.bridge.ipc.connect.side_effect = error
        with patch('bridge.app.service._unsupported_desktop_create_queue', return_value=None) as fallback, \
                patch('bridge.app.service.create_empty') as create, \
                patch('bridge.app.service.open_in_desktop') as navigate:
            with self.assertRaises(IPCConnectionError) as raised:
                self.bridge.create_chat('local|independent', 'New chat', str(uuid.uuid4()))
        self.assertIs(raised.exception, error)
        fallback.assert_called_once_with(error, 'local')
        self.bridge._save_creations.assert_not_called()
        create.assert_not_called()
        navigate.assert_not_called()


class UnsupportedDesktopQueueGateTests(unittest.TestCase):
    def test_requires_local_windows_explicit_fallback_state_and_same_live_cli(self):
        from bridge.app import service

        error = IPCConnectionError('fixture unsupported desktop', 'desktop_version_unsupported',
                                   retryable=False)
        error.queue_executable = r'C:\fixture\codex.exe'
        with patch.object(service.os, 'name', 'nt'), \
                patch.object(service.os.path, 'isabs', return_value=True), \
                patch('bridge.platforms.windows.codex_cdp.running_queue_executable',
                      return_value=r'C:\fixture\codex.exe'), \
                patch('bridge.app.service.desktop_queue.available', return_value=True) as available:
            for code in ('desktop_version_unsupported', 'desktop_debug_not_enabled'):
                error.code = code
                self.assertEqual(service._unsupported_desktop_create_queue(error, 'local'),
                                 r'C:\fixture\codex.exe')
                self.assertIsNone(service._unsupported_desktop_create_queue(error, 'remote'))
            for code in ('desktop_access_denied', 'desktop_debug_unavailable',
                         'desktop_identity_changed', 'desktop_version_unknown'):
                error.code = code
                self.assertIsNone(service._unsupported_desktop_create_queue(error, 'local'))
            error.code = 'desktop_version_unsupported'
            available.return_value = False
            self.assertIsNone(service._unsupported_desktop_create_queue(error, 'local'))

    def test_rejects_a_queue_path_that_no_longer_matches_the_running_gui(self):
        from bridge.app import service

        error = IPCConnectionError('fixture unsupported desktop', 'desktop_version_unsupported',
                                   retryable=False)
        error.queue_executable = r'C:\fixture\old-codex.exe'
        with patch.object(service.os, 'name', 'nt'), \
                patch.object(service.os.path, 'isabs', return_value=True), \
                patch('bridge.platforms.windows.codex_cdp.running_queue_executable',
                      return_value=r'C:\fixture\new-codex.exe'), \
                patch('bridge.app.service.desktop_queue.available', return_value=True) as available:
            self.assertIsNone(service._unsupported_desktop_create_queue(error, 'local'))
        available.assert_not_called()


if __name__ == '__main__':
    unittest.main()
