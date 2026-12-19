import os
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

from bridge.app.service import Bridge, LiveSession
from bridge.clients.codex.ipc import IPCConnectionError, IPCError
from bridge.clients.codex.desktop_queue import QueueUnconfirmed, QueueRejected


@unittest.skipUnless(os.name == "nt", "The desktop-bundled queue is Windows-only")
class DesktopQueueServiceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.bridge = object.__new__(Bridge)
        self.bridge.host = "local"
        self.bridge.store = object()
        self.bridge.codex_home = Path(self.directory.name)
        self.bridge.submit_lock = threading.Lock()
        self.bridge.submissions = {}
        self.bridge._save_ledger = Mock()
        self.bridge._open_desktop = Mock()
        self.thread_id = str(uuid.uuid4())
        self.submission_id = str(uuid.uuid4())
        self.session = LiveSession(self.thread_id)
        self.session.origin = "desktop"
        self.session.origin_verified = True
        self.session.transport_error = IPCConnectionError(
            "unsupported", "desktop_version_unsupported", retryable=False)
        self.session.transport_error.queue_executable = str(Path(self.directory.name) / "codex.exe")
        self.bridge.session = Mock(return_value=self.session)
        running = patch(
            "bridge.platforms.windows.codex_cdp.running_queue_executable",
            return_value=self.session.transport_error.queue_executable)
        self.running = running.start()
        self.addCleanup(running.stop)
        available = patch("bridge.clients.codex.desktop_queue.available", return_value=True)
        self.available = available.start()
        self.addCleanup(available.stop)
        enqueue = patch(
            "bridge.clients.codex.desktop_queue.enqueue", return_value="00000000-0000-4000-8000-000000000001")
        self.enqueue = enqueue.start()
        self.addCleanup(enqueue.stop)

    def test_queue_response_is_idempotent_by_submission_id(self):
        first = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)
        second = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertEqual(first["status"], "desktop-queued")
        self.assertTrue(second["duplicate"])
        self.enqueue.assert_called_once()
        self.bridge._open_desktop.assert_called_once_with(self.thread_id, "local")
        self.assertEqual(first["activationStatus"], "requested")
        self.assertEqual(second["activationStatus"], "requested")
        self.bridge._save_ledger.assert_called()

    def test_unloaded_chat_is_opened_only_after_the_message_is_queued(self):
        calls = []
        self.enqueue.side_effect = lambda *args: calls.append("queue") or str(uuid.uuid4())
        self.bridge._open_desktop.side_effect = lambda *args: calls.append("open")

        result = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertEqual(calls, ["queue", "open"])
        self.assertEqual(result["status"], "desktop-queued")
        self.assertNotIn("connected", result)
        self.assertNotIn("executed", result)

    def test_failed_desktop_open_preserves_receipt_without_resubmitting(self):
        self.bridge._open_desktop.side_effect = OSError("private-path")

        first = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)
        second = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertEqual(first["status"], "desktop-queued")
        self.assertEqual(first["activationStatus"], "failed")
        self.assertEqual(second["activationError"], first["activationError"])
        self.assertNotIn("private-path", first["activationError"])
        self.enqueue.assert_called_once()
        self.bridge._open_desktop.assert_called_once()

    def test_explicit_queue_activation_opens_existing_chat_without_resending(self):
        result = self.bridge.activate(self.thread_id)

        self.assertIs(result, self.session)
        self.assertFalse(result.connected)
        self.bridge._open_desktop.assert_called_once_with(self.thread_id, "local")
        self.enqueue.assert_not_called()

    def test_explicit_queue_activation_failure_does_not_resend(self):
        self.bridge._open_desktop.side_effect = OSError("cannot open")

        with self.assertRaisesRegex(IPCError, "无法自动打开"):
            self.bridge.activate(self.thread_id)

        self.enqueue.assert_not_called()

    def test_missing_debug_flag_can_queue_once_and_open_without_claiming_live_connection(self):
        self.session.transport_error.code = 'desktop_debug_not_enabled'
        first = self.bridge.enqueue_desktop(self.thread_id, 'hello', self.submission_id)
        second = self.bridge.enqueue_desktop(self.thread_id, 'hello', self.submission_id)
        self.assertEqual(first['status'], 'desktop-queued')
        self.assertTrue(second['duplicate'])
        self.assertFalse(self.session.connected)
        self.enqueue.assert_called_once()
        self.bridge._open_desktop.assert_called_once_with(self.thread_id, 'local')

    def test_missing_debug_flag_allows_explicit_queue_activation(self):
        self.session.transport_error.code = 'desktop_debug_not_enabled'
        self.assertIs(self.bridge.activate(self.thread_id), self.session)
        self.assertFalse(self.session.connected)
        self.bridge._open_desktop.assert_called_once_with(self.thread_id, 'local')
        self.enqueue.assert_not_called()

    def test_queue_fallback_does_not_mask_port_identity_or_access_failures(self):
        for code in ('desktop_debug_unavailable', 'desktop_identity_changed',
                     'desktop_access_denied', 'desktop_version_unknown',
                     'desktop_handshake_failed'):
            with self.subTest(code=code):
                self.session.transport_error.code = code
                with self.assertRaises(IPCError):
                    self.bridge.enqueue_desktop(self.thread_id, 'hello', self.submission_id)
        self.running.assert_not_called()
        self.available.assert_not_called()
        self.enqueue.assert_not_called()
        self.bridge._open_desktop.assert_not_called()

    def test_explicit_retry_leaves_text_queue_after_desktop_port_is_enabled(self):
        self.session.transport_error.code = 'desktop_debug_not_enabled'
        self.running.return_value = None
        self.bridge.ipc = Mock()
        self.bridge.closed = threading.Event()
        def connected(session, **kwargs):
            session.connected = True
        self.bridge._refresh_async = Mock(side_effect=connected)
        result = self.bridge.activate(self.thread_id)
        self.assertIs(result, self.session)
        self.assertTrue(result.connected)
        self.assertIsNone(result.transport_error)
        self.bridge.ipc.allow_retry.assert_called_once()
        self.bridge._refresh_async.assert_called_once_with(self.session, force=True)
        self.bridge._open_desktop.assert_not_called()
        self.enqueue.assert_not_called()

    def test_unconfirmed_write_and_failed_activation_remain_unconfirmed(self):
        self.enqueue.side_effect = QueueUnconfirmed("uncertain")
        self.bridge._open_desktop.side_effect = OSError("cannot open")

        result = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["activationStatus"], "failed")
        self.assertNotIn("消息已提交", result["activationError"])

    def test_unconfirmed_send_is_never_replayed_for_same_submission(self):
        self.enqueue.side_effect = QueueUnconfirmed("unconfirmed")

        first = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)
        second = self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertEqual(first["status"], "unknown")
        self.assertEqual(second["status"], "unknown")
        self.assertTrue(second["duplicate"])
        self.enqueue.assert_called_once()
        self.bridge._open_desktop.assert_called_once_with(self.thread_id, "local")

    def test_rejected_send_is_removed_from_ledger(self):
        self.enqueue.side_effect = QueueRejected("rejected")

        with self.assertRaisesRegex(ValueError, "rejected"):
            self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.assertNotIn(self.thread_id + ":" + self.submission_id, self.bridge.submissions)
        self.bridge._open_desktop.assert_not_called()

    def test_changed_process_is_not_given_a_stale_queue_executable(self):
        self.running.return_value = str(Path(self.directory.name) / "other.exe")

        with self.assertRaises(IPCError):
            self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.enqueue.assert_not_called()
        self.bridge._open_desktop.assert_not_called()

    def test_only_an_unconnected_desktop_thread_can_use_queue(self):
        self.session.origin = "cli"

        with self.assertRaises(IPCError):
            self.bridge.enqueue_desktop(self.thread_id, "hello", self.submission_id)

        self.enqueue.assert_not_called()

    def test_invalid_identifier_or_empty_text_never_reaches_queue(self):
        with self.assertRaises(ValueError):
            self.bridge.enqueue_desktop(self.thread_id, "hello", "not-a-uuid")
        with self.assertRaises(ValueError):
            self.bridge.enqueue_desktop(self.thread_id, "  ", self.submission_id)

        self.enqueue.assert_not_called()


if __name__ == "__main__":
    unittest.main()
