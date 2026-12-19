"""Recognize reviewed desktop contracts in a registered Store renderer.

Only inspect bounded packed resources. No extraction, JS execution, remote
templates, or guesses about the meaning of unknown exports.
"""
import hashlib
import json
import re
import struct
from collections import Counter
from functools import lru_cache
from html.parser import HTMLParser


_MIB = 1024 * 1024
_ASSET = re.compile(r'[0-9]{1,12}\.[0-9a-f]{10,64}\.js')
_ENTRY = re.compile(rb'export\{\w+ as __webpack_require__\};\s*(?://# sourceMappingURL=[\w.]+)?\s*$')


class _Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []

    def handle_starttag(self, tag, attrs):
        if tag != 'script':
            return
        attr = dict(attrs)
        src = attr.get('src') or ''
        if (attr.get('type') == 'module' and 'async' not in attr and len(attrs) == len(attr)
                and src.startswith('/assets/') and _ASSET.fullmatch(src[8:])):
            self.scripts.append(src[8:])


def _read(stream, base, item, limit):
    size, offset = item['size'], item['offset']
    if (item.get('unpacked') or 'link' in item or type(size) is not int or not 0 < size <= limit
            or not isinstance(offset, str) or not re.fullmatch(r'[0-9]{1,10}', offset)):
        raise ValueError('Invalid packed resource')
    stream.seek(base + int(offset))
    data = stream.read(size)
    integrity = item['integrity']
    if (len(data) != size or integrity['algorithm'] != 'SHA256'
            or hashlib.sha256(data).hexdigest() != integrity['hash']):
        raise ValueError('Desktop resource integrity mismatch')
    return data


def _resources(stream):
    marker, header, payload, length = struct.unpack('<4I', stream.read(16))
    if (marker != 4 or header != payload + 4 or not 0 < length <= 16 * _MIB
            or not 8 <= header - length <= 11):
        raise ValueError('Invalid renderer header')
    root = json.loads(stream.read(length))['files']['webview']['files']
    assets = root['assets']['files']
    base = 8 + header
    page = _Page()
    page.feed(_read(stream, base, root['index.html'], _MIB).decode('utf-8'))
    page.close()
    if not 1 <= len(page.scripts) <= 24:
        raise ValueError('Unexpected renderer page')
    entries = [name for name in page.scripts
               if _ENTRY.search(_read(stream, base, assets[name], 2 * _MIB)[-512:])]
    if len(entries) != 1:
        raise ValueError('Ambiguous renderer entry')
    # The two reviewed layouts group the manager and state in large JS chunks.
    # A split into unrelated small chunks needs a new adapter review.
    chunks = [item for name, item in assets['async']['files'].items()
              if _ASSET.fullmatch(name) and item['size'] >= _MIB // 2]
    if len(chunks) > 128 or sum(item['size'] for item in chunks) > 128 * _MIB:
        raise ValueError('Unexpected renderer size')
    return ('app://-/assets/' + entries[0],
            (_read(stream, base, item, 20 * _MIB) for item in chunks))


# Each role must be unique and use the same reviewed export convention.
# Anchors limit matching to one individual factory, never the whole bundle.
_ROLES = (
    (b'getManagerForHost:', (b'abortController:new AbortController', b'.abortController.abort()')),
    (b'status:"unavailable",client:null', (b'"ready"', b'"disconnected"', b'hostId:', b'client:')),
    (b'AppServerManager RPC is unavailable for hostId:', (b'.forHost(', b'.rpc.dup()', b'.onRpcBroken(')),
    (b'.requiresOpenaiAuth', (b'.authMethod', b'?.read()??null', b'.subscribe(', b'?.session')),
)
_MODULE = re.compile(rb'(?<=[,{])([a-zA-Z0-9]{4}):\(function\(\w+,(\w+),(\w+)\)\{')


def _modules(chunk, anchor, required):
    if chunk.count(anchor) > 128:
        raise ValueError('Ambiguous desktop module')
    previous = -1
    for occurrence in re.finditer(re.escape(anchor), chunk):
        pos = occurrence.start()
        # Locate the immediately enclosing Rspack factory, not an adjacent one.
        opening = chunk.rfind(b':(function(', max(0, pos - 16384), pos)
        if opening < 5 or opening == previous:
            continue
        previous = opening
        match = _MODULE.match(chunk, opening - 4)
        if not match:
            continue
        boundary = _MODULE.search(chunk, match.end(), opening + 16384)
        if not boundary or boundary.start() <= pos or chunk[boundary.start()-3:boundary.start()] != b'}),':
            continue
        body = chunk[match.end():boundary.start()]
        if all(token in body for token in required):
            yield match, body


def _layout(roles):
    (_, context), (connection_id, connection), (_, manager), (_, account) = roles
    dependency = re.escape(b'("' + connection_id + b'")')
    binding = re.search(rb'(\w+)=\w+' + dependency, manager)
    if not binding or not re.search(dependency, context) or b'},p:' not in manager:
        raise ValueError('Inconsistent desktop state dependencies')
    # Verify that the getter returns the context installed by the corresponding
    # setter and the registry uses the raw connection signal.
    for layout, getter, raw, ready, identity in (
        ('classic', b'lv', b'M4', b'VN', b'bV'),
        ('compact', b'l', b'M', b'V', b'b'),
    ):
        reader = re.search(rb'[,{}]' + getter + rb':function\(\)\{return (\w+)\}\}\)\}\),$', context)
        if (reader and b'return ' + reader[1] + b'=' in context
                and b'{' + raw + b':' in connection and b',' + ready + b':' in connection
                and b'.get(' + binding[1] + b'.' + raw + b',' in manager
                and b',' + identity + b':' in account):
            return layout
    raise ValueError('Unknown desktop export convention')


# Match only the reviewed call and acknowledgement. In recent releases the
# catch clause imports the delivery classifier from a separate Rspack chunk.
_START = re.compile(
    rb'async startTurnWithOutcome\((\w+),(\w+)\)\{try\{return await this\.#\w+\(\)'
    rb'\.startTurn\(\1,\2\),"accepted"\}catch\((\w+)\)\{return ([^{};]{1,512})\}\}')
_OUTCOME = re.compile(
    rb'[,{](\w+):function\((\w+)\)\{return \2 instanceof \w+\|\|\2 instanceof \w+'
    rb'&&"not-sent"===\2\.delivery\.stage\?"rejected":"unconfirmed"\}(?=[,}])')


def _outcome_exports(chunk):
    """Collect only verified exports, without retaining the JS or invoking it."""
    if b'"unconfirmed"' not in chunk:
        return
    for module, body in _modules(chunk, b'"unconfirmed"', (b'"rejected"',)):
        _, exports, loader = module.groups()
        prefix = loader + b'.d(' + exports + b',{},{'
        if body.count(prefix) != 1 or not body.endswith(b'})}),'):
            continue
        table = body[body.index(prefix) + len(prefix) - 1:]
        for match in _OUTCOME.finditer(table):
            yield module[1], match[1]


def _can_send(chunk, conversation, outcomes):
    if b'clientUserMessageId' not in chunk or b'inheritThreadSettings' not in chunk:
        return False
    if chunk.count(b'async startTurnWithOutcome(') != 1:
        return False
    start = _START.search(chunk)
    if not start:
        return False
    # Both methods must belong to the same factory. Bind the import to that
    # factory's loader, never to a similarly named variable in another module.
    first, last = sorted((conversation, start.start()))
    opening = chunk.rfind(b':(function(', max(0, last - 256 * 1024), first)
    factory = _MODULE.match(chunk, opening - 4) if opening >= 5 else None
    if not factory or chunk.find(b':(function(', first, last) != -1:
        return False
    caught, result = start[3], start[4]
    error_type = caught + rb' instanceof \w+(?:\.\w+)?'
    delivery = error_type + rb'&&"not-sent"===' + caught + rb'\.delivery\.stage'
    if re.fullmatch(error_type + rb'(?:\|\|' + delivery + rb')?\?"rejected":"unconfirmed"', result):
        return True
    call = re.fullmatch(rb'(\w+)\.(\w+)\(' + caught + rb'\)', result)
    if not call:
        return False
    imports = re.findall(rb'(?:\bvar |\blet |\bconst |,)' + call[1] + b'=' + factory[3]
                         + rb'\("([a-zA-Z0-9]{4})"\)', chunk[factory.end():first])
    return len(imports) == 1 and outcomes.count((imports[0], call[2])) == 1


def _capabilities(chunk, outcomes):
    # RPC proxies may return a function even for a missing method. Check the
    # actual local facade as well, before the runtime does its live checks.
    first = chunk.index(b'get getConversation()')
    facade = chunk[max(0, first-32768):first+65536]
    required = (b'get getHostId()', b'get hasLocalHistorySubscription()', b'subscribe(',
                b'case"thread"', b'case"conversation"')
    state = (b'turnHistory', b'entitiesByKey', b'islands', b'listState', b'historyAttached',
             b'modelSettings', b'tokenUsageInfo', b'goalState', b'runtimeStatus', b'collaborationMode')
    if not all(k in facade for k in required) or not all(k in chunk for k in state):
        raise ValueError('Unknown conversation contract')

    def method(name):
        start = facade.find(name)
        return facade[start:start+512] if start >= 0 else b''

    stop = method(b'async interruptConversationWithOutcome(')
    send = _can_send(chunk, first, outcomes)
    attachments = send and all(s in chunk for s in (b'localImage', b'fileAttachments', b'commentAttachments'))
    return attachments, {
        'send': send,
        'settings': (b'get updateThreadSettingsForNextTurn()' in facade
                     and b'async applyThreadSettings(' in chunk and b'"thread/settings/update"' in chunk),
        'interrupt': b'"user-stop"' in stop and b'"accepted"' in stop,
        'edit': b'get editLastUserTurn()' in facade,
        'history': b'get ensureConversationHistoryLoaded()' in facade,
        'approve': all(b'get replyWith' + name + b'()' in facade for name in (
            b'CommandExecutionApprovalDecision', b'FileChangeApprovalDecision',
            b'PermissionsRequestApprovalResponse', b'UserInputResponse', b'McpServerElicitationResponse')),
    }


def match_renderer(entry, chunks, digest):
    roles = [[] for _ in _ROLES]
    facade = None
    outcomes = []
    definitions = Counter()
    for chunk in chunks:
        # A second definition could replace a valid classifier with a different
        # one. Count IDs independently of the export match and chunk order.
        for marker in re.finditer(rb':\(function\(', chunk):
            pos = marker.start()
            if pos >= 5 and (factory := _MODULE.match(chunk, pos - 4)):
                definitions[factory[1]] += 1
                if len(definitions) > 131072:
                    raise ValueError('Unexpected renderer module count')
        outcomes.extend(_outcome_exports(chunk))
        for candidates, (anchor, required) in zip(roles, _ROLES):
            if anchor in chunk:
                candidates.extend((module[1], body) for module, body in _modules(chunk, anchor, required))
                if len(candidates) > 1:
                    raise ValueError('Ambiguous desktop role')
        if b'get getConversation()' in chunk:
            if facade is not None or chunk.count(b'get getConversation()') != 1:
                raise ValueError('Ambiguous conversation facade')
            facade = chunk
    if not all(roles) or facade is None:
        raise ValueError('Desktop contract not recognized')
    selected = [role[0] for role in roles]
    modules = [key.decode('ascii') for key, _ in selected]
    if len(set(modules)) != len(modules):
        raise ValueError('Conflicting desktop roles')
    unique = [item for item in outcomes if definitions[item[0]] == 1]
    attachments, features = _capabilities(facade, unique)
    return {'entry': entry, 'modules': modules, 'renderer': digest, 'attachments': attachments,
            'layout': _layout(selected), 'features': features}


@lru_cache(maxsize=4)
def recognize_renderer(path, identity, digest):
    """Cache by the same file identity as discovery; never cache the JS data."""
    try:
        with path.open('rb') as stream:
            entry, chunks = _resources(stream)
            return match_renderer(entry, chunks, digest)
    except (ValueError, KeyError, AttributeError, TypeError, OSError, struct.error, RecursionError):
        return None
