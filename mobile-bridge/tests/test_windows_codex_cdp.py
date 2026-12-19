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
from test_codex_renderer import archive as renderer_archive, chunk


def write_package(executable, version=cdp.AUDITED_VERSION):
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.write_bytes(b'gui fixture')
    archive = executable.parent/'resources/app.asar'
    archive.parent.mkdir(parents=True, exist_ok=True)
    package = json.dumps({'version': version}).encode()
    index = json.dumps({'files': {'package.json': {'size': len(package), 'offset': '0'}}}).encode()
    archive.write_bytes(struct.pack('<4I', 4, len(index) + 8, len(index) + 4, len(index)) + index + package)
    if isinstance(version, str) and cdp.BUILDS.get(version, {}).get('renderer'):
        archive.with_name('webview.asar').write_bytes(b'renderer fixture')
    return archive


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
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
        cdp._REJECTED.clear()
        self.addCleanup(cdp._REJECTED.clear)

    def patch(self, name, *args, **kwargs):
        value = patch.object(cdp, name, *args, **kwargs)
        self.addCleanup(value.stop)
        return value.start()

    def assert_unavailable(self, value):
        self.assertEqual(value.get('code'), 'desktop_debug_unavailable')
        self.assertIn('高阁', value.get('error', ''))

    def register_store_package(self, executable=None, *, family='OpenAI.Codex_test', **attributes):
        executable = executable or self.executable
        root = self.root
        (root/'AppxManifest.xml').write_text(
            '<Package><Applications><Application Id="ChatGPT" Executable="app\\ChatGPT.exe">'
            '<VisualElements /></Application></Applications></Package>', encoding='utf-8')
        cli = executable.parent/'resources/codex.exe'
        cli.parent.mkdir(parents=True, exist_ok=True)
        cli.write_bytes(b'official cli fixture')
        self.patch('windows_installations', return_value={'packages': [
            {'Name': 'OpenAI.Codex', 'InstallLocation': str(root), 'PackageFamilyName': family, **attributes}]})
        return str(cli.resolve())

    def fixture_update(self, **overrides):
        write_package(self.executable, '99.12.42')
        self.archive.with_name('webview.asar').write_bytes(renderer_archive(chunk()))
        attrs = dict(family='OpenAI.Codex_2p2nqsd0c76g0', PackageSignature='Store', IsDevelopmentMode=False)
        return self.register_store_package(**{**attrs, **overrides})

    def test_local_match_requires_production_store_registration(self):
        for settings in (dict(family='OpenAI.Codex_fake'), dict(PackageSignature='Developer'),
                         dict(IsDevelopmentMode=True), dict(IsDevelopmentMode=None)):
            with self.subTest(settings=settings):
                self.fixture_update(**settings)
                with patch.object(cdp, 'recognize_renderer') as recognize:
                    self.assertEqual(cdp.discover_codex_cdp()['code'], 'desktop_version_unsupported')
                    recognize.assert_not_called()

    def test_local_contract_bound_to_process_and_verified_settings(self):
        cli = self.fixture_update()
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['profile']['layout'], 'compact')
        self.assertIsNone(cdp.running_queue_executable())
        with patch.object(cdp, 'windows_installations', side_effect=AssertionError('unexpected enumeration')):
            self.assertTrue(cdp.verify_codex_cdp(result))
            altered = dict(result, profile=dict(result['profile'], layout='classic'))
            self.assertFalse(cdp.verify_codex_cdp(altered))
            self.assertFalse(cdp.reject_desktop_contract(altered))
            self.assertTrue(cdp.reject_desktop_contract(result))
            self.assertFalse(cdp.verify_codex_cdp(result))
        fallback = cdp.discover_codex_cdp()
        self.assertEqual(fallback['code'], 'desktop_version_unsupported')
        self.assertEqual(fallback['queueExecutable'], cli)
        self.assertEqual(cdp.running_queue_executable(), cli)
        self.listeners.return_value = [('127.0.0.1', 9239, 99)]
        self.assertIsNone(cdp.running_queue_executable())
        self.listeners.return_value = [('127.0.0.1', 9239, 32)]
        self.native['processIdentity'] = '987654322'
        self.assertTrue(cdp.verify_codex_cdp(cdp.discover_codex_cdp()))
        self.assertIsNone(cdp.running_queue_executable())

    def test_recognized_update_without_port_prompts_for_restart(self):
        cli = self.fixture_update()
        self.process['CommandLine'] = [self.path]
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['code'], 'desktop_debug_not_enabled')
        self.assertEqual(result['queueExecutable'], cli)

    def test_unverified_sender_requires_identity_checks_before_text_fallback(self):
        cli = self.fixture_update()
        self.archive.with_name('webview.asar').write_bytes(renderer_archive(chunk(delegated=True)))
        config = cdp.discover_codex_cdp()
        self.assertFalse(config['profile']['features']['send'])
        self.assertTrue(config['profile']['features']['settings'])
        self.assertIsNone(cdp.running_queue_executable())
        self.assertTrue(cdp.reject_desktop_contract(config))
        fallback = cdp.discover_codex_cdp()
        self.assertEqual(fallback['code'], 'desktop_version_unsupported')
        self.assertIn('消息发送接口', fallback['error'])
        self.assertEqual(fallback['queueExecutable'], cli)
        self.assertEqual(cdp.running_queue_executable(), cli)
        self.listeners.return_value = [('127.0.0.1', 9239, 99)]
        self.assertNotIn('queueExecutable', cdp.discover_codex_cdp())
        self.assertIsNone(cdp.running_queue_executable())

    def test_discover_and_verify_audited_gui(self):
        result = cdp.discover_codex_cdp()
        self.assertEqual(result, {'port': 9239, 'pid': 32, 'executable': self.path,
                                  'version': cdp.AUDITED_VERSION, 'processIdentity': '987654321'})
        self.assertTrue(cdp.verify_codex_cdp(result))

    def test_each_reviewed_build_uses_its_own_version_and_renderer_identity(self):
        for version in sorted(cdp.REVIEWED_DESKTOP_VERSIONS):
            with self.subTest(version=version):
                write_package(self.executable, version)
                webview = self.archive.with_name('webview.asar')
                webview.write_bytes(b'reviewed renderer fixture')
                result = cdp.discover_codex_cdp()
                self.assertEqual(result['version'], version)
                self.assertTrue(cdp.verify_codex_cdp(result))
                # An in-place equal-size rewrite can share an NTFS clock tick.
                # Model an installed archive swap even when both times match.
                replacement = webview.with_suffix('.new')
                replacement.write_bytes(b'replaced renderer fixture')
                timestamp = webview.stat().st_mtime_ns
                os.utime(replacement, ns=(timestamp, timestamp))
                self.assertEqual(replacement.stat().st_size, webview.stat().st_size)
                replacement.replace(webview)
                self.assertFalse(cdp.verify_codex_cdp(result))
                result = cdp.discover_codex_cdp()
                webview.unlink()
                self.assertFalse(cdp.verify_codex_cdp(result))

    def test_non_default_explicit_port(self):
        self.process['CommandLine'] = [self.path, '--remote-debugging-port=49231']
        self.listeners.return_value = [('127.0.0.1', 49231, 32)]
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['port'], 49231)
        self.assertTrue(cdp.verify_codex_cdp(result))

    def test_identical_renderer_reuses_profile_without_trusting_version_or_mutated_config(self):
        write_package(self.executable, '99.1001.42')
        renderer = self.archive.with_name('webview.asar')
        renderer.write_bytes(b'reviewed fixture')
        profile = {**cdp.BUILDS['26.1209.22210'], 'renderer': cdp.hashlib.sha256(renderer.read_bytes()).hexdigest()}
        with patch.dict(cdp.BUILDS, {'26.1209.22210': profile}):
            result = cdp.discover_codex_cdp()
            self.assertEqual(result['version'], '99.1001.42')
            self.assertTrue(cdp.verify_codex_cdp(result))
            self.assertFalse(cdp.verify_codex_cdp({**result, 'profile': dict(profile, attachments=False)}))
            renderer.write_bytes(b'different renderer')
            self.assertFalse(cdp.verify_codex_cdp(result))
            self.assertEqual(cdp.discover_codex_cdp()['code'], 'desktop_version_unsupported')

    def test_separate_renderer_is_required_before_discovering_the_new_build(self):
        write_package(self.executable, '26.1201.41126')
        self.archive.with_name('webview.asar').unlink()
        self.assert_unavailable(cdp.discover_codex_cdp())
        self.assertFalse(cdp._PROOFS)

    def test_no_port_is_actionable(self):
        self.process['CommandLine'] = [self.path]
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['code'], 'desktop_debug_not_enabled')
        self.assertIn('未开启', result['error'])
        self.assertIn('重启 ChatGPT', result['error'])
        self.assertIn('模型选择、附件', result['error'])

    def test_supported_no_port_can_offer_registered_queue_until_desktop_restart(self):
        expected = self.register_store_package()
        for version in sorted(cdp.REVIEWED_DESKTOP_VERSIONS):
            with self.subTest(version=version):
                write_package(self.executable, version)
                self.process['CommandLine'] = [self.path]
                result = cdp.discover_codex_cdp()
                self.assertEqual(result['code'], 'desktop_debug_not_enabled')
                self.assertEqual(result['queueExecutable'], expected)
                self.assertEqual(cdp.running_queue_executable(), expected)
                self.process['CommandLine'] = [self.path, '--remote-debugging-port=9239']
                self.assertIsNone(cdp.running_queue_executable())
                self.assertEqual(cdp.discover_codex_cdp()['version'], version)

    def test_supported_invalid_debugger_never_offers_a_queue_fallback(self):
        self.register_store_package()
        for flags in (
                ['--remote-debugging-port=bad'], ['--remote-debugging-pipe'],
                ['--remote-debugging-port=9239', '--remote-debugging-port=9239'],
                ['--remote-debugging-address=0.0.0.0']):
            with self.subTest(flags=flags):
                self.process['CommandLine'] = [self.path, *flags]
                result = cdp.discover_codex_cdp()
                self.assertNotIn('queueExecutable', result)
                self.assertIsNone(cdp.running_queue_executable())
        self.process['CommandLine'] = [self.path, '--remote-debugging-port=9239']
        self.listeners.return_value = [('127.0.0.1', 9239, 999)]
        self.assertNotIn('queueExecutable', cdp.discover_codex_cdp())
        self.assertIsNone(cdp.running_queue_executable())

    def test_running_version_reported_before_port_check_with_old_version_also_installed(self):
        old = Path(self.temp.name)/'old/ChatGPT.exe'
        write_package(old)
        registered = {self.path, cdp._canonical(old)}
        self.patch('_registered_executables', return_value=registered)
        self.process['CommandLine'] = [self.path]
        write_package(self.executable, '99.9999.99999')
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['code'], 'desktop_version_unsupported')
        self.assertIn('99.9999.99999', result['error'])
        self.assertIn('检查组件更新', result['error'])
        self.assertNotIn('端口', result['error'])
        self.native_mock.assert_not_called()
        self.listeners.assert_not_called()

    def test_two_running_versions_are_ambiguous(self):
        newer = Path(self.temp.name)/'new/ChatGPT.exe'
        write_package(newer, '26.1201.41126')
        newer_path = cdp._canonical(newer)
        self.patch('_registered_executables', return_value={self.path, newer_path})
        self.patch('_processes', return_value=[self.process, {
            **self.process, 'ProcessId': 33, 'ExecutablePath': newer_path,
            'CommandLine': [newer_path]}])
        result = cdp.discover_codex_cdp()
        self.assert_unavailable(result)
        self.assertIn('多个', result['error'])
        self.native_mock.assert_not_called()

    def test_missing_or_malformed_version_has_its_own_error(self):
        for value in (None, '', 'invalid/private-text', ['malformed']):
            with self.subTest(value=value):
                write_package(self.executable, value)
                result = cdp.discover_codex_cdp()
                self.assertEqual(result['code'], 'desktop_version_unknown')
                self.assertNotIn('private-text', result['error'])
        self.archive.unlink()
        self.assertEqual(cdp.discover_codex_cdp()['code'], 'desktop_version_unknown')
        self.native_mock.assert_not_called()

    def test_unsupported_running_store_desktop_provides_only_its_bundled_cli(self):
        expected = self.register_store_package()
        self.process['CommandLine'] = [self.path]
        write_package(self.executable, '99.9999.99999')
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['code'], 'desktop_version_unsupported')
        self.assertEqual(result['queueExecutable'], expected)
        self.assertIn('99.9999.99999', result['error'])
        self.assertIn('检查组件更新', result['error'])
        self.native_mock.assert_not_called()
        self.listeners.assert_not_called()

    def test_platform_discovery_does_not_probe_queue_client_capabilities(self):
        self.register_store_package()
        self.process['CommandLine'] = [self.path]
        write_package(self.executable, '99.9999.99999')
        with patch('bridge.clients.codex.desktop_queue.available') as probe:
            result = cdp.discover_codex_cdp()
        probe.assert_not_called()
        self.assertEqual(result['code'], 'desktop_version_unsupported')
        self.assertIn('queueExecutable', result)
        self.assertIn('检查组件更新', result['error'])

    def test_no_registered_msix_or_no_adjacent_cli_does_not_provide_cli_path(self):
        write_package(self.executable, '99.9999.99999')
        result = cdp.discover_codex_cdp()
        self.assertEqual(result['code'], 'desktop_version_unsupported')
        self.assertNotIn('queueExecutable', result)
        self.register_store_package()
        (self.executable.parent/'resources/codex.exe').unlink()
        result = cdp.discover_codex_cdp()
        self.assertNotIn('queueExecutable', result)

    def test_queue_cli_requires_manifest_to_name_this_exact_running_gui(self):
        expected = self.register_store_package()
        self.process['CommandLine'] = [self.path]
        write_package(self.executable, '99.9999.99999')
        manifest = self.root/'AppxManifest.xml'
        manifest.write_text(
            '<Package><Applications><Application Id="Shim" Executable="app\\Codex.exe">'
            '<VisualElements /></Application></Applications></Package>', encoding='utf-8')
        self.assertIsNone(cdp._queue_executable_for_registered_gui(self.path))
        manifest.write_text(
            '<Package><Applications><Application Id="ChatGPT" Executable="app\\ChatGPT.exe">'
            '<VisualElements /></Application></Applications></Package>', encoding='utf-8')
        self.assertEqual(cdp._queue_executable_for_registered_gui(self.path), expected)

    def test_running_queue_cli_revalidates_live_unsupported_process_and_package(self):
        expected = self.register_store_package()
        write_package(self.executable, '99.9999.99999')
        self.assertEqual(cdp.running_queue_executable(), expected)
        self.assertEqual(self.native_mock.call_count, 2)
        self.native_mock.reset_mock()
        write_package(self.executable, cdp.AUDITED_VERSION)
        self.assertIsNone(cdp.running_queue_executable())
        self.native_mock.assert_not_called()

    def test_running_queue_cli_fails_closed_for_process_identity_change(self):
        self.register_store_package()
        write_package(self.executable, '99.9999.99999')
        self.native_mock.side_effect = [self.native, {**self.native, 'processIdentity': '1234'}]
        self.assertIsNone(cdp.running_queue_executable())

    def test_running_queue_cli_requires_unique_current_session_main(self):
        self.register_store_package()
        write_package(self.executable, '99.9999.99999')
        self.patch('_processes', return_value=[self.process, {
            **self.process, 'ProcessId': 33}])
        self.assertIsNone(cdp.running_queue_executable())
        self.native_mock.assert_not_called()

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
