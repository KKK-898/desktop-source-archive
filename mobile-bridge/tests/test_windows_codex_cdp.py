import json
import os
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from bridge.platforms.windows import codex_cdp as cdp


def write_package(executable, version=cdp.AUDITED_VERSION):
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.write_bytes(b'gui fixture')
    archive = executable.parent/'resources/app.asar'
    archive.parent.mkdir(parents=True, exist_ok=True)
    package = json.dumps({'version': version}).encode()
    index = json.dumps({'files': {'package.json': {'size': len(package), 'offset': '0'}}}).encode()
    archive.write_bytes(struct.pack('<4I', 4, len(index) + 8, len(index) + 4, len(index)) + index + package)
    return archive


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.executable = Path(self.temp.name)/'app/ChatGPT.exe'
        self.archive = write_package(self.executable)
        self.path = cdp._canonical(self.executable)
        self.process = {'ProcessId': 32, 'SessionId': 3, 'ExecutablePath': self.path,
                        'CommandLine': [self.path, '--remote-debugging-port=9239']}
        self.native = {'executable': self.path, 'processIdentity': '987654321', 'sessionId': 3}
        self.patch('_registered_executables', return_value={self.path})
        self.patch('_processes', return_value=[self.process])
        self.patch('_command_line_args', side_effect=lambda value: value)
        self.patch('_current_session', return_value=3)
        self.native_mock = self.patch('_native_process', return_value=self.native)
        self.listeners = self.patch('_listeners', return_value=[('127.0.0.1', 9239, 32)])
        self.patch('os', SimpleNamespace(name='nt', path=os.path))
        cdp._PROOFS.clear()
        self.addCleanup(cdp._PROOFS.clear)

    def patch(self, name, *args, **kwargs):
        value = patch.object(cdp, name, *args, **kwargs)
        self.addCleanup(value.stop)
        return value.start()

    def assert_unavailable(self, value):
        self.assertEqual(value.get('code'), 'desktop_debug_unavailable')
        self.assertIn('高阁', value.get('error', ''))

    def test_discover_and_verify_audited_gui(self):
        result = cdp.discover_codex_cdp()
        self.assertEqual(result, {'port': 9239, 'pid': 32, 'executable': self.path,
                                  'version': cdp.AUDITED_VERSION, 'processIdentity': '987654321'})
        self.assertTrue(cdp.verify_codex_cdp(result))

    def test_non_default_explicit_port(self):
        self.process['CommandLine'] = [self.path, '--remote-debugging-port=49231']
        self.listeners.return_value = [('127.0.0.1', 49231, 32)]
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['port'], 49231)
        self.assertTrue(cdp.verify_codex_cdp(result))

    def test_no_port_is_actionable(self):
        self.process['CommandLine'] = [self.path]
        result = cdp.discover_codex_cdp()
        self.assert_unavailable(result)
        self.assertIn('未开启', result['error'])

    def test_unsupported_version_is_not_selected(self):
        write_package(self.executable, '26.1121.1')
        self.assertIsNone(cdp.discover_codex_cdp())

    def test_unregistered_gui_is_not_selected(self):
        self.patch('_registered_executables', return_value=set())
        self.assertIsNone(cdp.discover_codex_cdp())

    def test_process_inventory_is_not_registration(self):
        self.patch('_registered_executables', return_value=set())
        self.assertIsNone(cdp.discover_codex_cdp())
        self.native_mock.assert_not_called()

    def test_other_session_is_not_selected(self):
        self.process['SessionId'] = 6
        self.assert_unavailable(cdp.discover_codex_cdp())
        self.native_mock.assert_not_called()

    def test_cli_is_not_selected(self):
        cli = Path(self.temp.name)/'app/resources/codex.exe'
        cli.write_bytes(b'cli fixture')
        self.process['ExecutablePath'] = str(cli)
        self.assert_unavailable(cdp.discover_codex_cdp())
        self.native_mock.assert_not_called()

    def test_renderer_and_crashpad_are_not_main(self):
        for kind in ('renderer', 'crashpad-handler', 'gpu-process', 'utility'):
            with self.subTest(kind=kind):
                self.process['CommandLine'] = [self.path, '--type=' + kind,
                                                '--remote-debugging-port=9239']
                self.assert_unavailable(cdp.discover_codex_cdp())
        self.native_mock.assert_not_called()

    def test_multiple_main_processes_are_ambiguous(self):
        self.patch('_processes', return_value=[self.process, {**self.process, 'ProcessId': 33}])
        result = cdp.discover_codex_cdp()
        self.assert_unavailable(result)
        self.assertIn('多个', result['error'])

    def test_other_application_owns_port(self):
        self.listeners.return_value = [('127.0.0.1', 9239, 999)]
        self.assert_unavailable(cdp.discover_codex_cdp())

    def test_wildcard_listener_is_not_accepted(self):
        self.listeners.return_value = [('0.0.0.0', 9239, 32)]
        self.assert_unavailable(cdp.discover_codex_cdp())

    def test_changed_native_executable_is_rejected(self):
        self.native_mock.return_value = {**self.native, 'executable': self.path + '.other'}
        self.assert_unavailable(cdp.discover_codex_cdp())

    def test_process_replaced_during_discovery_is_rejected(self):
        self.native_mock.side_effect = [self.native, {**self.native, 'processIdentity': '1234'}]
        self.assert_unavailable(cdp.discover_codex_cdp())

    def test_pid_reuse_invalidates_existing_configuration(self):
        result = cdp.discover_codex_cdp()
        self.native_mock.return_value = {**self.native, 'processIdentity': '1234'}
        self.assertFalse(cdp.verify_codex_cdp(result))
        self.native_mock.return_value = self.native
        self.assertFalse(cdp.verify_codex_cdp(result))

    def test_current_session_change_invalidates_configuration(self):
        result = cdp.discover_codex_cdp()
        self.patch('_current_session', return_value=5)
        self.assertFalse(cdp.verify_codex_cdp(result))

    def test_listener_owner_change_invalidates_configuration(self):
        result = cdp.discover_codex_cdp()
        self.listeners.return_value = [('127.0.0.1', 9239, 999)]
        self.assertFalse(cdp.verify_codex_cdp(result))

    def test_package_update_invalidates_configuration(self):
        result = cdp.discover_codex_cdp()
        write_package(self.executable, '26.1121.123456')
        self.assertFalse(cdp.verify_codex_cdp(result))

    def test_executable_update_invalidates_configuration(self):
        result = cdp.discover_codex_cdp()
        self.executable.write_bytes(b'different executable')
        self.assertFalse(cdp.verify_codex_cdp(result))

    def test_forged_configuration_has_no_provenance(self):
        config = {'port': 9239, 'pid': 32, 'executable': self.path,
                  'version': cdp.AUDITED_VERSION, 'processIdentity': '987654321'}
        self.assertFalse(cdp.verify_codex_cdp(config))
        self.native_mock.assert_not_called()

    def test_tampered_configuration_is_rejected(self):
        result = cdp.discover_codex_cdp()
        for key, value in (('port', 9238), ('pid', 33), ('version', '26.1121.1'),
                           ('processIdentity', '1'), ('port', True), ('pid', True)):
            with self.subTest(key=key, value=value):
                self.assertFalse(cdp.verify_codex_cdp({**result, key: value}))
        self.assertTrue(cdp.verify_codex_cdp(result))

    def test_os_failure_does_not_expose_command_line(self):
        self.patch('_processes', side_effect=OSError('secret-token command line'))
        result = cdp.discover_codex_cdp()
        self.assert_unavailable(result)
        self.assertNotIn('secret', json.dumps(result))

    def test_verification_os_failure_returns_false(self):
        result = cdp.discover_codex_cdp()
        self.native_mock.side_effect = OSError('process exited')
        self.assertFalse(cdp.verify_codex_cdp(result))


class ArgumentTests(unittest.TestCase):
    def test_port_must_be_a_real_separate_switch(self):
        self.assertIsNone(cdp._debug_port(['gui.exe', '--other=--remote-debugging-port=9239']))
        self.assertIsNone(cdp._debug_port(['gui.exe', '--', '--remote-debugging-port=9239']))
        self.assertEqual(cdp._debug_port(['gui.exe', '--remote-debugging-port', '9239']), 9239)

    def test_invalid_or_ambiguous_ports_are_rejected(self):
        for args in (['--remote-debugging-port=0'], ['--remote-debugging-port=65536'],
                     ['--remote-debugging-port=-1'], ['--remote-debugging-port'],
                     ['--remote-debugging-port=not-a-number'], ['-remote-debugging-port=9239'],
                     ['--remote-debugging-port=9239', '--remote-debugging-port=9239'],
                     ['--remote-debugging-port=9239', '--remote-debugging-pipe'],
                     ['--remote-debugging-port=9239', '--remote-debugging-address=0.0.0.0']):
            with self.subTest(args=args), self.assertRaises(ValueError):
                cdp._debug_port(['gui.exe', *args])

    def test_alternative_child_flag_prefixes_are_rejected(self):
        for arg in ('--type=renderer', '-type=renderer', '/type=renderer', '--type', '--utility-sub-type=network'):
            with self.subTest(arg=arg):
                self.assertFalse(cdp._is_main(['gui.exe', arg]))

    @unittest.skipUnless(os.name == 'nt', 'Windows command line parser')
    def test_native_parser_preserves_embedded_and_quoted_arguments(self):
        expected = [r'C:\Program Files\Codex\ChatGPT.exe', '--other=--remote-debugging-port=3333',
                    '--user-data-dir=C:\\profile with spaces\\', '--remote-debugging-port=49231']
        actual = cdp._command_line_args(subprocess.list2cmdline(expected))
        self.assertEqual(actual, expected)
        self.assertEqual(cdp._debug_port(actual), 49231)


class RegistrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.gui = self.root/'app/ChatGPT.exe'
        write_package(self.gui)

    def test_running_process_does_not_register_an_application(self):
        with patch.object(cdp, 'windows_installations', return_value={
                'processes': [{'ProcessName': 'ChatGPT', 'Path': str(self.gui)}]}):
            self.assertEqual(cdp._registered_executables(), set())

    def test_manifest_entry_is_required_for_store_package(self):
        package = {'Name': 'OpenAI.Codex', 'InstallLocation': str(self.root)}
        with patch.object(cdp, 'windows_installations', return_value={'packages': [package]}):
            self.assertEqual(cdp._registered_executables(), set())
            (self.root/'AppxManifest.xml').write_text(
                '<Package><Applications><Application Id="App" Executable="app\\ChatGPT.exe">'
                '<VisualElements /></Application></Applications></Package>', encoding='utf-8')
            shim = self.root/'app/Codex.exe'
            shim.write_bytes(b'shim')
            self.assertEqual(cdp._registered_executables(), {cdp._canonical(self.gui)})

    def test_registered_app_path_can_name_gui(self):
        with patch.object(cdp, 'windows_installations', return_value={
                'appPaths': [{'Name': 'ChatGPT.exe', 'Path': str(self.gui)}]}):
            self.assertEqual(cdp._registered_executables(), {cdp._canonical(self.gui)})

    def test_package_metadata_is_bounded(self):
        self.assertEqual(cdp._version(self.gui), cdp.AUDITED_VERSION)
        archive = self.gui.parent/'resources/app.asar'
        archive.write_bytes(struct.pack('<4I', 4, 64, 64, 999999999))
        with self.assertRaises(ValueError):
            cdp._version(self.gui)


@unittest.skipUnless(os.name == 'nt', 'Windows native identity APIs')
class NativeReadOnlyTests(unittest.TestCase):
    def test_current_process_identity_is_stable_and_in_current_session(self):
        first = cdp._native_process(os.getpid())
        second = cdp._native_process(os.getpid())
        self.assertEqual(first, second)
        self.assertEqual(first['sessionId'], cdp._current_session())
        self.assertTrue(Path(first['executable']).is_file())
        self.assertGreater(int(first['processIdentity']), 0)

    def test_native_tcp_table_contains_well_formed_rows(self):
        for address, port, pid in cdp._listeners():
            self.assertIsInstance(address, str)
            self.assertGreater(port, 0)
            self.assertLess(port, 65536)
            self.assertGreaterEqual(pid, 0)


if __name__ == '__main__':
    unittest.main()
