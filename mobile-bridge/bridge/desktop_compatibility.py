"""Desktop adapter profiles. Signed additions cannot change local adapter policy."""
import json
import re

from bridge.resources import source_text


def validate_profiles(profiles, *, bundled=False):
    if not isinstance(profiles, dict) or len(profiles) > 128:
        raise ValueError('Invalid desktop profile list')
    hashes = {}
    for version, profile in profiles.items():
        if (not re.fullmatch(r'[0-9]{1,10}(?:\.[0-9]{1,10}){2,3}', version)
                or not isinstance(profile, dict)
                or set(profile) != {'entry', 'modules', 'renderer', 'attachments'}
                or type(profile['attachments']) is not bool
                or not isinstance(profile['entry'], str)
                or not re.fullmatch(r'app://-/assets/[0-9]{1,12}\.[0-9a-f]{10,64}\.js', profile['entry'])):
            raise ValueError('Invalid desktop profile')
        modules = profile['modules']
        if (not isinstance(modules, list) or len(modules) != 4
                or not all(isinstance(key, str) and re.fullmatch(r'[A-Za-z0-9+/]{4}', key) for key in modules)
                or len(set(modules)) != 4):
            raise ValueError('Invalid desktop module IDs')
        digest = profile['renderer']
        if digest is None and bundled:
            continue
        if (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
                or hashes.setdefault(digest, profile) != profile):
            raise ValueError('Invalid or ambiguous renderer fingerprint')
    return profiles


BUILDS = validate_profiles(json.loads(source_text('desktop_profiles.json')), bundled=True)
REVIEWED_DESKTOP_VERSIONS = frozenset(BUILDS)
DEFAULT_VERSION = next(iter(BUILDS))
DESKTOP_QUEUE_ERRORS = frozenset(("desktop_version_unsupported", "desktop_debug_not_enabled"))
OPTIONAL_FEATURES = frozenset(('send', 'settings', 'edit', 'history', 'interrupt', 'approve'))


def runtime_source(version, profile):
    # Pass only the profile selected by verified discovery to this lease.
    if 'layout' in profile:
        # Local Store matching only. Never accept these fields from a catalog.
        fields = dict(profile)
        layout, features = fields.pop('layout'), fields.pop('features', None)
        if (layout not in ('classic', 'compact') or not isinstance(features, dict)
                or features.keys() != OPTIONAL_FEATURES or any(type(v) is not bool for v in features.values())):
            raise ValueError('Invalid desktop contract')
        validate_profiles({version: fields})
        builds = {version: profile}
    else:
        builds = validate_profiles({version: profile}, bundled=version in BUILDS)
    return source_text('clients/codex/desktop_runtime.js').replace(
        '/*DESKTOP_PROFILES*/{}', json.dumps(builds), 1)
