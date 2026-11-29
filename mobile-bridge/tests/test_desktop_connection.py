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

    def test_no_modern_fallback_for_explicit_or_remote_endpoint(self):
        self.connection.modern_allowed = False
        self.missing()
        with self.assertRaises(IPCConnectionError):
            self.connection.connect()
        self.discover.assert_not_called()

    def test_missing_debug_port_is_cached_until_manual_retry(self):
        self.missing()
        self.discover.return_value = {
            'code': 'desktop_debug_unavailable', 'error': '请从高阁重新启动 Codex。'}
        for _ in range(3):
            with self.assertRaises(IPCConnectionError) as raised:
                self.connection.connect()
            self.assertEqual(raised.exception.code, 'desktop_debug_unavailable')
        self.discover.assert_called_once()
        self.connection.allow_retry()
        self.discover.return_value = {'port': 1234}
        self.connection.connect()
        self.assertTrue(self.connection.is_modern)
        self.assertEqual(self.discover.call_count, 2)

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
