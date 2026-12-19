"""Safety and failure semantics for desktop Codex queue support."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from bridge.clients.codex import desktop_queue


_THREAD = '152db2b1-858b-4c50-ac12-bc1a3d038bde'
_QUEUE_ID = 'aa2db2b1-858b-4c50-ac12-bc1a3d038bde'
_HELP = ('Queue a message for an existing session\n'
         '--thread <THREAD>\n'
         '--message <TEXT>\n')


class DesktopQueueTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.home = self.root / 'codex-home'
        self.home.mkdir()
        self.cli = self.root / 'codex.exe'
        self.cli.write_bytes(b'test-binary')
        desktop_queue._HELP_CACHE.clear()

    def tearDown(self):
        desktop_queue._HELP_CACHE.clear()

    def _result(self, returncode=0, stdout=_HELP):
        value = Mock()
        value.returncode = returncode
        value.stdout = stdout.encode()
        return value

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_available_checks_explicit_cli_capability_and_caches_file_identity(self, run):
        run.return_value = self._result()
        self.assertTrue(desktop_queue.available(self.cli))
        self.assertTrue(desktop_queue.available(str(self.cli)))
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], [str(self.cli.resolve()), 'queue', '--help'])

        self.cli.write_bytes(b'replaced-test-binary')
        run.return_value = self._result(stdout='Codex help without queue support')
        self.assertFalse(desktop_queue.available(self.cli))
        self.assertEqual(run.call_count, 2)

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_available_fails_closed_on_missing_relative_or_unsupported_cli(self, run):
        self.assertFalse(desktop_queue.available(self.root / 'missing.exe'))
        self.assertFalse(desktop_queue.available('codex'))
        run.return_value = self._result(stdout='No queue command')
        self.assertFalse(desktop_queue.available(self.cli))

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_enqueue_uses_one_message_argument_without_resume_or_shell(self, run):
        run.side_effect = [
            self._result(),
            self._result(stdout=f'Queued message {_QUEUE_ID} for thread {_THREAD}.\n'),
        ]
        result = desktop_queue.enqueue(self.cli, self.home, _THREAD, '--resume payload')
        self.assertEqual(result, _QUEUE_ID)
        command = run.call_args.args[0]
        self.assertEqual(command[:4], [str(self.cli.resolve()), 'queue', '--thread', _THREAD])
        self.assertEqual(command[4], '--message=--resume payload')
        self.assertNotIn('OPENAI_API_KEY', run.call_args.kwargs['env'])
        self.assertEqual(run.call_args.kwargs['env']['CODEX_HOME'], str(self.home))
        self.assertNotIn('--resume', command)
        self.assertEqual(run.call_args.kwargs['stdin'], subprocess.DEVNULL)

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_rejects_invalid_identifiers_empty_text_and_oversize_before_queue(self, run):
        run.return_value = self._result()
        cases = [
            ('not-a-uuid', 'hello'),
            (_THREAD, ''),
            (_THREAD, 'invalid\x00message'),
            (_THREAD, '🙂' * 7_000),
            (_THREAD, 'a' * (desktop_queue._MAX_COMMAND_LINE_UNITS + 1)),
        ]
        for thread_id, text in cases:
            with self.subTest(text_length=len(text)), self.assertRaises(desktop_queue.QueueRejected):
                desktop_queue.enqueue(self.cli, self.home, thread_id, text)
        self.assertEqual(run.call_count, 1)  # Capability discovery only.

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_process_start_failure_is_definite_rejection(self, run):
        run.side_effect = [self._result(), OSError()]
        with self.assertRaises(desktop_queue.QueueRejected):
            desktop_queue.enqueue(self.cli, self.home, _THREAD, 'hello')

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_timeout_and_nonzero_exit_are_unconfirmed_and_never_echo_input(self, run):
        sensitive_text = 'private-synthetic-' + 'secret'
        run.side_effect = [
            self._result(),
            subprocess.TimeoutExpired([str(self.cli)], 1),
        ]
        with self.assertRaises(desktop_queue.QueueUnconfirmed) as error:
            desktop_queue.enqueue(self.cli, self.home, _THREAD, sensitive_text)
        self.assertNotIn(sensitive_text, str(error.exception))

        run.side_effect = [
            self._result(),
            self._result(returncode=1, stdout='failed without echo'),
        ]
        with self.assertRaises(desktop_queue.QueueUnconfirmed):
            desktop_queue.enqueue(self.cli, self.home, _THREAD, sensitive_text)

    @patch('bridge.clients.codex.desktop_queue.subprocess.run')
    def test_invalid_cli_receipt_is_unconfirmed_without_replaying(self, run):
        run.side_effect = [self._result(), self._result(stdout='')]
        with self.assertRaises(desktop_queue.QueueUnconfirmed):
            desktop_queue.enqueue(self.cli, self.home, _THREAD, 'hello')
        self.assertEqual(run.call_count, 2)


if __name__ == '__main__':
    unittest.main()
