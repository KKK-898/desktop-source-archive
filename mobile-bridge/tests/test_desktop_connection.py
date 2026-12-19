"""Transport selection must never replay writes or trust legacy schema claims."""
import unittest
from unittest.mock import Mock, patch

from bridge.clients.codex.desktop_connection import DesktopConnection
from bridge.clients.codex.ipc import IPCConnectionError, IPCError
from test_codex_desktop_protocol import bridge_fixture, session_fixture


class DesktopConnectionTests(unittest.TestCase):
    def setUp(self):
        self.events = Mock()
        self.connection = DesktopConnection('fixture', self.events)
        self.legacy = Mock(client_id='legacy')
        self.connection.legacy = self.legacy
        self.discovery = patch('bridge.clients.codex.desktop_connection.discover_modern_desktop')
        self.discover = self.discovery.start()
        self.addCleanup(self.discovery.stop)
        self.factory = patch('bridge.clients.codex.desktop_connection.modern_client')
        self.modern = self.factory.start()
        self.addCleanup(self.factory.stop)
        capability = patch('bridge.clients.codex.desktop_connection.desktop_queue.available',
                           return_value=True)
        self.queue_available = capability.start()
        self.addCleanup(capability.stop)

    def missing(self):
        self.legacy.client_id = None
        self.legacy.connect.side_effect = IPCConnectionError(
            'missing', 'desktop_endpoint_missing', retryable=False)

    def test_legacy_success_never_probes_or_installs_modern_runtime(self):
        self.connection.connect()
        self.assertIs(self.connection.selected, self.legacy)
        self.discover.assert_not_called()
        self.modern.assert_not_called()

    def test_missing_legacy_uses_one_verified_modern_transport(self):
        self.missing()
        config = {'port': 1234, 'pid': 42}
        self.discover.return_value = config
        self.connection.connect()
        self.modern.assert_called_once_with(config, self.events, self.connection.on_disconnect)
        self.assertTrue(self.connection.is_modern)
        self.connection.request('write', {'once': True})
        self.modern.return_value.request.assert_called_once()
        self.legacy.request.assert_not_called()

    def test_other_failures_never_switch_transports(self):
        for code in ('desktop_access_denied', 'desktop_handshake_failed', 'desktop_connect_failed'):
            with self.subTest(code=code):
                self.connection.allow_retry()
                self.legacy.connect.side_effect = IPCConnectionError('failure', code)
                with self.assertRaises(IPCConnectionError):
                    self.connection.connect()
        self.discover.assert_not_called()

    def test_rejected_automatic_match_rechecks_queue_without_any_writes(self):
        self.missing()
        config = {'port': 1234, 'profile': {'layout': 'compact'}}
        self.discover.side_effect = [config, {'code': 'desktop_version_unsupported', 'error': 'unsupported',
                                              'queueExecutable': 'official.exe'}]
        self.modern.return_value.connect.side_effect = IPCConnectionError('mismatch', 'desktop_runtime_incompatible')
        with patch('bridge.platforms.windows.codex_cdp.reject_desktop_contract', return_value=True) as reject:
            with self.assertRaises(IPCConnectionError) as raised:
                self.connection.connect()
            reject.assert_called_once_with(config)
        self.assertTrue(raised.exception.retryable)
        self.assertEqual(raised.exception.queue_executable, 'official.exe')
        self.modern.return_value.close.assert_called_once()
        self.modern.return_value.request.assert_not_called()
        self.legacy.request.assert_not_called()

    def test_automatic_match_never_switches_on_unknown_send_outcome(self):
        self.missing()
        self.discover.return_value = {'port': 1234, 'profile': {'layout': 'compact'}}
        self.modern.return_value.request.side_effect = IPCConnectionError('unknown', 'desktop_outcome_unknown')
        self.connection.connect()
        with self.assertRaises(IPCConnectionError) as raised:
            self.connection.request('write', {'once': True})
        self.assertEqual(raised.exception.code, 'desktop_outcome_unknown')
        self.modern.return_value.request.assert_called_once()
        self.discover.assert_called_once()
        self.queue_available.assert_not_called()

    def test_no_modern_fallback_for_explicit_or_remote_endpoint(self):
        self.connection.modern_allowed = False
        self.missing()
        with self.assertRaises(IPCConnectionError):
            self.connection.connect()
        self.discover.assert_not_called()

    def test_missing_debug_port_is_cached_until_manual_retry_or_cooldown(self):
        self.missing()
        self.discover.return_value = {
            'code': 'desktop_debug_not_enabled', 'error': '请从高阁重新启动 Codex。'}
        for _ in range(3):
            with self.assertRaises(IPCConnectionError) as raised:
                self.connection.connect()
            self.assertEqual(raised.exception.code, 'desktop_debug_not_enabled')
        self.discover.assert_called_once()
        self.connection.allow_retry()
        self.discover.return_value = {'port': 1234}
        self.connection.connect()
        self.assertTrue(self.connection.is_modern)
        self.assertEqual(self.discover.call_count, 2)

    def test_passive_recovery_after_profile_update_never_replays_a_write(self):
        self.missing()
        self.discover.side_effect = [{'code': 'desktop_version_unsupported', 'error': 'old'}, {'port': 1234}]
        with patch('bridge.clients.codex.desktop_connection.time.monotonic', return_value=100) as clock:
            for _ in range(2):
                with self.assertRaises(IPCConnectionError):
                    self.connection.connect()
            self.discover.assert_called_once()
            clock.return_value = 116
            self.connection.connect()
            self.assertTrue(self.connection.is_modern)
            self.modern.return_value.request.assert_not_called()
            self.legacy.request.assert_not_called()

    def test_unsupported_desktop_carries_only_private_registered_cli_path(self):
        self.missing()
        config = {'code': 'desktop_version_unsupported',
                  'error': '当前 Codex 桌面版本 26.9999.1 未适配，请检查组件更新。',
                  'queueExecutable': r'C:\Program Files\Codex\resources\codex.exe'}
        self.discover.return_value = config
        with self.assertRaises(IPCConnectionError) as raised:
            self.connection.connect()
        self.assertEqual(raised.exception.code, 'desktop_version_unsupported')
        self.assertEqual(raised.exception.queue_executable, config['queueExecutable'])
        self.queue_available.assert_called_once_with(config['queueExecutable'])
        self.assertIn('26.9999.1', str(raised.exception))
        self.assertIn('检查组件更新', str(raised.exception))
        self.assertIn('纯文本队列', str(raised.exception))

    def test_missing_debug_flag_preserves_restart_guidance_with_verified_queue(self):
        self.missing()
        message = '当前 Codex 未开启桌面连接端口，请通过高阁启动或重启 Codex 后重试。'
        self.discover.return_value = {
            'code': 'desktop_debug_not_enabled', 'error': message,
            'queueExecutable': r'C:\Program Files\Codex\resources\codex.exe'}
        with self.assertRaises(IPCConnectionError) as raised:
            self.connection.connect()
        self.assertEqual(str(raised.exception), message)
        self.assertEqual(raised.exception.code, 'desktop_debug_not_enabled')
        self.assertEqual(raised.exception.queue_executable, self.discover.return_value['queueExecutable'])
        self.modern.assert_not_called()

    def test_registered_cli_without_queue_capability_preserves_error_and_cannot_queue(self):
        for code in ('desktop_version_unsupported', 'desktop_debug_not_enabled'):
            with self.subTest(code=code):
                self.connection.allow_retry()
                self.missing()
                self.queue_available.return_value = False
                self.discover.return_value = {
                    'code': code, 'error': 'Original recovery guidance',
                    'queueExecutable': r'C:\Program Files\Codex\resources\codex.exe'}
                with self.assertRaises(IPCConnectionError) as raised:
                    self.connection.connect()
                self.assertEqual(str(raised.exception), 'Original recovery guidance')
                self.assertFalse(hasattr(raised.exception, 'queue_executable'))

    def test_other_errors_never_carry_private_cli_path(self):
        for code in ('desktop_version_unknown', 'desktop_debug_unavailable',
                     'desktop_identity_changed', 'desktop_access_denied',
                     'desktop_handshake_failed'):
            with self.subTest(code=code):
                self.connection.allow_retry()
                self.missing()
                self.discover.return_value = {
                    'code': code, 'error': 'not compatible',
                    'queueExecutable': r'C:\private\resources\codex.exe'}
                with self.assertRaises(IPCConnectionError) as raised:
                    self.connection.connect()
                self.assertFalse(hasattr(raised.exception, 'queue_executable'))
        self.queue_available.assert_not_called()

    def test_unknown_write_is_never_replayed_or_reconnected(self):
        self.connection.connect()
        self.legacy.request.side_effect = IPCError('unknown result')
        self.legacy.connect.reset_mock()
        with self.assertRaisesRegex(IPCError, 'unknown'):
            self.connection.request('write', {})
        self.legacy.request.assert_called_once()
        self.legacy.connect.assert_not_called()
        self.discover.assert_not_called()

    def test_runtime_install_failure_is_before_chat_creation(self):
        self.missing()
        self.discover.return_value = {'port': 1234}
        self.modern.return_value.connect.side_effect = IPCError('unsupported runtime')
        with self.assertRaises(IPCConnectionError) as raised:
            self.connection.connect()
        self.assertEqual(raised.exception.stage, 'initialize')
        self.assertFalse(raised.exception.retryable)
        self.assertIsNone(self.connection.selected)
        self.modern.return_value.close.assert_called_once()
        self.modern.return_value.request.assert_not_called()

    def test_manual_reconnect_after_legacy_exit_can_select_modern(self):
        self.connection.connect()
        self.missing()
        self.connection.allow_retry()
        self.discover.return_value = {'port': 1234}
        self.connection.connect()
        self.assertTrue(self.connection.is_modern)

    def test_legacy_peer_cannot_supply_private_normalized_schema(self):
        self.connection._legacy_event({'method': 'gaoge-desktop-state-changed'})
        self.events.assert_not_called()
        event = {'method': 'thread-stream-state-changed'}
        self.connection._legacy_event(event)
        self.events.assert_called_once_with(event)


class ModernSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bridge_fixture()
        self.session = session_fixture(self.bridge)
        self.connection = DesktopConnection('fixture')
        self.modern = Mock(client_id='gaoge-runtime:fixture')
        self.connection.selected = self.modern
        self.bridge.ipc = self.connection

    def event(self, **overrides):
        event = {'method': 'gaoge-desktop-state-changed', 'version': 1,
                 'sourceClientId': 'gaoge-runtime:fixture',
                 'params': {'hostId': 'local', 'conversationId': 'chat',
                            'change': {'type': 'snapshot', 'revision': 1,
                                       'conversationState': {'id': 'chat', 'turns': [],
                                                             'title': 'Live desktop'}}}}
        event.update(overrides)
        return event

    def test_own_snapshot_establishes_live_connection(self):
        self.bridge._event(self.event())
        self.assertTrue(self.session.connected)
        self.assertEqual(self.session.owner, self.modern.client_id)
        self.assertEqual(self.session.state['title'], 'Live desktop')

    def test_wrong_generation_or_transport_cannot_attach(self):
        self.bridge._event(self.event(sourceClientId='gaoge-runtime:old'))
        self.assertFalse(self.session.connected)
        self.connection.selected = self.connection.legacy
        self.bridge._event(self.event())
        self.assertFalse(self.session.connected)

    def test_only_version_one_full_snapshots_are_accepted(self):
        for version in (13, True, None):
            self.bridge._event(self.event(version=version))
            self.assertFalse(self.session.connected)
        event = self.event()
        event['params']['change']['type'] = 'patches'
        self.bridge._event(event)
        self.assertFalse(self.session.connected)


if __name__ == '__main__':
    unittest.main()
