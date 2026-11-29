"""Exercise desktop stream compatibility without opening a real desktop chat."""
import copy
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from bridge.app.service import Bridge, LiveSession
from bridge.clients.codex.ipc import IPCError


def bridge_fixture():
    bridge = Bridge.__new__(Bridge)
    bridge.host = 'local'
    bridge.live = {}
    bridge.lock = threading.RLock()
    bridge.closed = threading.Event()
    bridge.notification_event = threading.Event()
    bridge.notification_dirty = set()
    bridge.notification_boundary = set()
    bridge.notification_cursor = 0
    bridge.accounts = None
    bridge.ipc = Mock()
    bridge._goal_runtime_available = lambda: False
    bridge.cli_sessions = Mock()
    bridge.cli_sessions.available.return_value = True
    return bridge


def session_fixture(bridge, identifier='chat'):
    session = LiveSession(identifier)
    session.origin_verified = True
    session.discovering = True
    session.state = {'id': identifier, 'turns': [], 'title': 'Original'}
    bridge.live[identifier] = session
    return session


def snapshot(version=13, identifier='chat', owner='owner', host='local', revision=1, **state):
    return {'method': 'thread-stream-state-changed', 'version': version,
            'sourceClientId': owner,
            'params': {'hostId': host, 'conversationId': identifier,
                       'change': {'type': 'snapshot', 'revision': revision,
                                  'conversationState': {'id': identifier, 'turns': [],
                                                        'title': 'Original', **state}}}}


def patches(version=13, base=1, revision=2, **kwargs):
    event = snapshot(version=version, revision=revision, **kwargs)
    event['params']['change'] = {
        'type': 'patches', 'baseRevision': base, 'revision': revision,
        'patches': [{'op': 'replace', 'path': ['title'], 'value': 'Updated'}]}
    return event


class DesktopStreamTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bridge_fixture()
        self.session = session_fixture(self.bridge)

    def test_verified_versions_accept_snapshots_and_revisioned_patches(self):
        for version in (11, 13):
            with self.subTest(version=version):
                self.session = session_fixture(self.bridge)
                self.bridge._event(snapshot(version=version))
                self.assertTrue(self.session.connected)
                self.assertEqual(self.session.owner, 'owner')
                self.bridge._event(patches(version=version))
                self.assertTrue(self.session.connected)
                self.assertEqual(self.session.revision, 2)
                self.assertEqual(self.session.state['title'], 'Updated')
                self.assertIsNone(self.session.error)

    def test_wrong_patch_base_and_stale_revision_disconnect_only_target(self):
        for event in (patches(base=99), patches(revision=0)):
            with self.subTest(event=event):
                self.session = session_fixture(self.bridge)
                other = session_fixture(self.bridge, 'other')
                self.bridge._event(snapshot())
                self.bridge._event(snapshot(identifier='other'))
                self.bridge._event(event)
                self.assertFalse(self.session.connected)
                self.assertIsNone(self.session.revision)
                self.assertEqual(self.session.state['title'], 'Original')
                self.assertTrue(other.connected)

    def test_other_owner_and_host_cannot_replace_state_or_report_protocol_failure(self):
        self.bridge._event(snapshot())
        original = copy.deepcopy(self.session.state)
        for event in (snapshot(owner='stranger', revision=2, title='Wrong'),
                      snapshot(version=99, owner='stranger'),
                      snapshot(version=99, host='ssh:other'),
                      snapshot(version=99, identifier='unwatched')):
            self.bridge._event(event)
        self.assertTrue(self.session.connected)
        self.assertEqual(self.session.state, original)
        self.assertIsNone(self.session.error)

    def test_unknown_versions_report_targeted_error_and_known_snapshot_recovers(self):
        other = session_fixture(self.bridge, 'other')
        self.bridge._event(snapshot())
        self.bridge._event(snapshot(identifier='other'))
        for version in (12, 14, None, '13', True):
            with self.subTest(version=version):
                self.bridge._event(snapshot(version=version))
                self.assertFalse(self.session.connected)
                self.assertIn('协议版本不兼容', self.session.error)
                self.assertIsNotNone(self.session.protocol_error)
                self.assertTrue(other.connected)
        self.bridge._event(snapshot(revision=2))
        self.assertTrue(self.session.connected)
        self.assertIsNone(self.session.protocol_error)
        self.assertIsNone(self.session.error)

    def test_invalid_revision_snapshot_and_patch_identity_do_not_overwrite_state(self):
        for kind in ('missing_revision', 'boolean_revision', 'snapshot_id', 'patch_id'):
            with self.subTest(kind=kind):
                self.session = session_fixture(self.bridge)
                self.bridge._event(snapshot())
                original = copy.deepcopy(self.session.state)
                event = snapshot(revision=2)
                if kind == 'missing_revision':
                    del event['params']['change']['revision']
                elif kind == 'boolean_revision':
                    event['params']['change']['revision'] = True
                elif kind == 'snapshot_id':
                    event['params']['change']['conversationState']['id'] = 'wrong'
                else:
                    event = patches()
                    event['params']['change']['patches'].append(
                        {'op': 'replace', 'path': ['id'], 'value': 'wrong'})
                self.bridge._event(event)
                self.assertFalse(self.session.connected)
                self.assertEqual(self.session.state, original)

    def test_cli_owner_must_match_original_host_directory_and_provider(self):
        self.session.origin = 'cli'
        self.session.desktop_owner_probe = 'found'
        self.session.owner = 'owner'
        self.session.saved_cwd = r'C:\project'
        self.session.saved_provider = 'provider'
        state = {'hostId': 'local', 'cwd': r'C:\project', 'modelProvider': 'provider'}
        self.bridge._event(snapshot(**state))
        self.assertTrue(self.session.connected)
        original = copy.deepcopy(self.session.state)
        for key, value in (('hostId', 'ssh:other'), ('cwd', r'C:\other'),
                           ('modelProvider', 'other')):
            with self.subTest(field=key):
                self.bridge._event(snapshot(revision=2, **{**state, key: value}))
                self.assertFalse(self.session.connected)
                self.assertEqual(self.session.state, original)
                self.assertIn('不匹配', self.session.error)


class DesktopActivationTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bridge_fixture()
        self.session = session_fixture(self.bridge)
        self.bridge.session = Mock(return_value=self.session)

    def test_stuck_owner_probe_times_out_without_opening_or_duplicate_probes(self):
        entered, release = threading.Event(), threading.Event()
        def attach(session):
            entered.set()
            release.wait(2)
        self.bridge._attach = Mock(side_effect=attach)
        try:
            with patch('bridge.app.service.OWNER_PROBE_TIMEOUT', .05), \
                    patch('bridge.app.service.open_in_desktop') as open_desktop:
                started = time.monotonic()
                with self.assertRaisesRegex(IPCError, '连接超时'):
                    self.bridge.activate('chat')
                self.assertLess(time.monotonic() - started, 1)
                self.assertTrue(entered.is_set())
                self.assertFalse(self.session.activating)
                self.assertIn('连接超时', self.session.error)
                with self.session.condition:
                    self.assertTrue(self.session.condition.wait_for(
                        lambda: not self.session.connecting, timeout=1))
                self.bridge._refresh_async(self.session, force=True)
                self.assertEqual(self.bridge._attach.call_count, 1)
                open_desktop.assert_not_called()
        finally:
            release.set()
            with self.session.condition:
                self.session.condition.wait_for(lambda: not self.session.owner_probe_inflight, timeout=1)

    def test_protocol_error_stops_activation_before_desktop_navigation(self):
        self.bridge._attach = Mock(side_effect=lambda session: self.bridge._event(snapshot(version=99)))
        with patch('bridge.app.service.open_in_desktop') as open_desktop:
            with self.assertRaisesRegex(IPCError, '协议版本不兼容'):
                self.bridge.activate('chat')
            self.assertFalse(self.session.activating)
            open_desktop.assert_not_called()

    def test_desktop_loading_deadline_does_not_block_on_later_probe(self):
        release = threading.Event()
        calls = []
        def attach(session):
            calls.append(session.id)
            if len(calls) > 1:
                release.wait(2)
        self.bridge._attach = Mock(side_effect=attach)
        try:
            with patch('bridge.app.service.OWNER_PROBE_TIMEOUT', .1), \
                    patch('bridge.app.service.DESKTOP_ACTIVATION_TIMEOUT', .05), \
                    patch('bridge.app.service.open_in_desktop') as open_desktop:
                started = time.monotonic()
                with self.assertRaisesRegex(IPCError, '桌面仍在加载'):
                    self.bridge.activate('chat')
                self.assertLess(time.monotonic() - started, 1)
                self.assertFalse(self.session.activating)
                open_desktop.assert_called_once_with('chat', 'local')
        finally:
            release.set()
            with self.session.condition:
                self.session.condition.wait_for(lambda: not self.session.owner_probe_inflight, timeout=1)


class DesktopIdleProtocolTests(unittest.TestCase):
    def test_shutdown_check_shares_protocol_support_and_fails_closed(self):
        for version, runtime, expected in ((11, 'idle', None), (13, 'idle', None),
                                           (13, 'active', '有任务运行'),
                                           (99, 'idle', '协议版本不兼容')):
            with self.subTest(version=version, runtime=runtime), tempfile.TemporaryDirectory() as directory:
                bridge = bridge_fixture()
                bridge.codex_home = Path(directory)
                bridge.remote_bridges = {}
                bridge.accounts = Mock()
                bridge.accounts.blockers.return_value = []
                bridge.hosts = Mock()
                bridge.hosts.lifecycle_hosts.return_value = {}
                bridge.store = Mock()
                bridge.store.lifecycle_threads.return_value = [{'id': 'chat'}]
                bridge.ipc = Mock(path='fixture')
                clients = []
                class PassiveIPC:
                    def __init__(self, path, on_event, on_disconnect):
                        self.on_event = on_event
                        self.closed = False
                        clients.append(self)
                    def connect(self):
                        pass
                    def request(self, *args, **kwargs):
                        return {'handledByClientId': 'owner'}
                    def follow(self, sid, owner, host):
                        self.on_event(snapshot(version=version, threadRuntimeStatus={'type': runtime}))
                    def close(self):
                        self.closed = True
                with patch('bridge.app.service.DesktopIPC', PassiveIPC):
                    if expected:
                        with self.assertRaisesRegex(ValueError, expected):
                            bridge.assert_desktop_idle()
                    else:
                        bridge.assert_desktop_idle()
                self.assertTrue(clients[0].closed)


if __name__ == '__main__':
    unittest.main()
