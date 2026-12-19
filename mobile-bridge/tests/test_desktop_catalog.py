import base64
import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from bridge import desktop_catalog as catalog
from bridge.desktop_compatibility import BUILDS, runtime_source


def b64(value):
    return base64.b64encode(value).decode()


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.private = Ed25519PrivateKey.generate()
        packet = b'Ed12345678' + self.private.public_key().public_bytes_raw()
        self.key = b64(('untrusted comment: fixture\n' + b64(packet)).encode())
        self.version = '99.1212.101'
        self.profile = dict(BUILDS['26.1209.22210'], renderer='a' * 64, attachments=False)

    def signed(self, **changes):
        value = dict(kind='gaoge-desktop-v1', revision=42, expires=int(time.time()) + 600,
                     profiles={self.version: self.profile})
        value.update(changes)
        payload = json.dumps(value).encode()
        sig = self.private.sign(hashlib.blake2b(payload).digest())
        packet = b64(b'ED12345678' + sig)
        comment = b64(self.private.sign(sig + b'fixture'))
        text = f'untrusted comment: test\n{packet}\ntrusted comment: fixture\n{comment}\n'
        return json.dumps(dict(payload=b64(payload), signature=b64(text.encode()))).encode()

    def test_requires_both_signatures_and_strict_declarative_data(self):
        raw = self.signed()
        valid = catalog.verify_catalog(raw, self.key)
        script = runtime_source(self.version, valid['profiles'][self.version])
        self.assertIn(self.version, script)
        self.assertNotIn('/*DESKTOP_PROFILES*/', script)
        env = json.loads(raw)
        for change in [dict(payload=b64(b'{}')), dict(signature=b64(
                base64.b64decode(env['signature']).replace(b'fixture', b'altered')))]:
            with self.assertRaises(InvalidSignature):
                catalog.verify_catalog(json.dumps({**env, **change}).encode(), self.key)
        for change in [dict(entry='https://example.invalid/entry.js'), dict(renderer=None),
                       dict(modules=['a', 'b', 'c', 'd']), dict(script='unexpected'), dict(attachments=1)]:
            with self.assertRaises(ValueError):
                catalog.verify_catalog(self.signed(profiles={self.version: {**self.profile, **change}}), self.key)
        with self.assertRaises(ValueError):
            catalog.verify_catalog(self.signed(expires=1), self.key)

    def test_download_uses_only_a_valid_bundled_https_directory(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(catalog, 'project_root', return_value=Path(folder)), \
                patch.object(catalog.http.client, 'HTTPSConnection') as connect:
            path = Path(folder) / 'resources/mobile-component-base.txt'
            path.parent.mkdir()
            with self.assertRaises(FileNotFoundError):
                catalog._download()
            for url in ['http://example.invalid/mobile', 'https://a@b/mobile', 'https://a:444/mobile',
                        'https://a/mobile/..', 'https://a/mobile?token=x']:
                path.write_text(url, encoding='utf-8')
                with self.assertRaises(ValueError):
                    catalog._download()
            connect.assert_not_called()
            path.write_text('https://example.invalid/v2/mobile', encoding='utf-8')
            response = connect.return_value.getresponse.return_value
            response.status, response.read.return_value = 200, b'catalog'
            self.assertEqual(catalog._download(), b'catalog')
            self.assertEqual(connect.call_args.args, ('example.invalid',))
            connect.return_value.request.assert_called_once_with('GET', '/v2/mobile/desktop-v1.json')
            connect.return_value.close.assert_called_once_with()

    def test_cache_revalidated_offline_and_lower_revision_ignored(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(catalog, 'public_key', return_value=self.key), \
                patch.object(catalog, '_catalog', {'revision': 0}), patch.object(catalog, '_download') as download:
            raw = self.signed()
            download.return_value = raw
            catalog._refresh(folder)
            self.assertEqual(catalog.signed_profile(self.version, 'a' * 64), self.profile)
            self.assertIsNone(catalog.signed_profile(self.version, 'b' * 64))
            self.assertIsNone(catalog.signed_profile('99.1212.100', 'a' * 64))
            catalog._catalog = {'revision': 0}
            download.side_effect = OSError('offline')
            catalog._refresh(folder)
            self.assertEqual(catalog.signed_profile(self.version, 'a' * 64), self.profile)
            download.side_effect = None
            download.return_value = self.signed(revision=41, profiles={})
            catalog._refresh(folder)
            self.assertEqual((Path(folder) / 'desktop-v1.json').read_bytes(), raw)
            download.return_value = self.signed(revision=43, profiles={})
            catalog._refresh(folder)
            self.assertIsNone(catalog.signed_profile(self.version, 'a' * 64))
