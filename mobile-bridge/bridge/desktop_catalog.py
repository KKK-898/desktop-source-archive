"""Optional signed additions to the bundled Windows desktop profiles."""
import base64
import hashlib
import http.client
import json
import logging
import re
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from bridge.desktop_compatibility import BUILDS, validate_profiles
from bridge.resources import project_root


LIMIT = 128 * 1024
_lock = threading.Lock()
_next_check = 0
_catalog = {'revision': 0, 'expires': 0, 'profiles': {}}


def public_key():
    root = project_root() if getattr(sys, 'frozen', False) else project_root().parent
    return (root / 'resources/mobile-component-public-key.txt').read_text(encoding='ascii').strip()


def _decode(text):
    if not isinstance(text, str):
        raise ValueError('Expected base64 text')
    return base64.b64decode(text, validate=True)


def _unique(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError('Duplicate desktop profile field')
    return result


def verify_catalog(raw, key):
    """Match the application's modern minisign envelope, including trusted comment."""
    if len(raw) > LIMIT:
        raise ValueError('Desktop catalog too large')
    env = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique)
    if not isinstance(env, dict) or set(env) != {'signature', 'payload'}:
        raise ValueError('Invalid desktop catalog envelope')
    payload = _decode(env['payload'])
    key_header, key_data = _decode(key).decode().splitlines()
    header, packet, comment, signature = _decode(env['signature']).decode().splitlines()
    public, signed = _decode(key_data), _decode(packet)
    if (not header.startswith('untrusted comment: ') or not key_header.startswith('untrusted comment: ')
            or not comment.startswith('trusted comment: ') or len(public) != 42 or len(signed) != 74
            or public[:2] not in (b'Ed', b'ED') or signed[:2] != b'ED' or signed[2:10] != public[2:10]):
        raise ValueError('Invalid desktop signature')
    verifier = Ed25519PublicKey.from_public_bytes(public[10:])
    verifier.verify(signed[10:], hashlib.blake2b(payload).digest())
    verifier.verify(_decode(signature), signed[10:] + comment.removeprefix('trusted comment: ').encode())
    catalog = json.loads(payload.decode('utf-8'), object_pairs_hook=_unique)
    if (not isinstance(catalog, dict) or set(catalog) != {'kind', 'revision', 'expires', 'profiles'}
            or catalog['kind'] != 'gaoge-desktop-v1' or type(catalog['revision']) is not int
            or catalog['revision'] <= 0 or type(catalog['expires']) is not int
            or catalog['expires'] <= time.time()):
        raise ValueError('Invalid or expired desktop catalog')
    profiles = validate_profiles(catalog['profiles'])
    for version, profile in profiles.items():
        if version in BUILDS and profile != BUILDS[version]:
            raise ValueError('Cannot replace a bundled desktop profile')
    return catalog


def signed_profile(version, digest):
    with _lock:
        profile = _catalog['profiles'].get(version)
        if profile and _catalog['expires'] > time.time() and profile['renderer'] == digest:
            return profile
    return None


def _download():
    from bridge.features.auth.tls import client_context
    raw = (project_root() / 'resources/mobile-component-base.txt').read_text(encoding='utf-8')
    base = urlsplit(raw)
    if (base.scheme != 'https' or not base.hostname or base.hostname.endswith('.')
            or base.port not in (None, 443) or any(c in raw for c in ('\\', '%', '?', '#', '@'))
            or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in raw)
            or not re.fullmatch(r'(?:/[A-Za-z0-9._~-]+)+', base.path)
            or any(part in ('.', '..') for part in base.path.split('/'))):
        raise ValueError('Invalid desktop catalog location')
    connection = http.client.HTTPSConnection(base.hostname, timeout=5, context=client_context())
    try:
        connection.request('GET', base.path + '/desktop-v1.json')
        response = connection.getresponse()
        if response.status != 200:
            raise OSError('Desktop catalog unavailable')
        return response.read(LIMIT + 1)
    finally:
        connection.close()


def _refresh(directory):
    global _catalog
    cache = Path(directory) / 'desktop-v1.json'
    for local in (True, False):
        try:
            if local:
                with cache.open('rb') as stream:
                    raw = stream.read(LIMIT + 1)
            else:
                raw = _download()
            candidate = verify_catalog(raw, public_key())
            with _lock:
                if candidate['revision'] <= _catalog['revision']:
                    continue
                _catalog = candidate
                if not local:
                    temporary = cache.with_suffix('.tmp')
                    temporary.write_bytes(raw)
                    temporary.replace(cache)
        except (OSError, http.client.HTTPException, ValueError, RecursionError, InvalidSignature):
            if not local:
                logging.getLogger(__name__).info('Desktop profile refresh unavailable; retaining verified data')


def refresh_async(directory):
    global _next_check
    with _lock:
        if time.monotonic() < _next_check:
            return
        _next_check = time.monotonic() + 300
    threading.Thread(target=_refresh, args=(directory,), daemon=True).start()
