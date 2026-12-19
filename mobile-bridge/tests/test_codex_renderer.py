"""Synthetic renderer archives. No desktop installation, network or JS required."""
import hashlib
import io
import json
import struct
import tempfile
import unittest
from pathlib import Path

from bridge.desktop_compatibility import runtime_source, validate_profiles
from bridge.platforms.windows import codex_renderer as renderer


INLINE = b'return e instanceof c?"rejected":"unconfirmed"'
DELEGATED = b'return b.a(e)'
HELPER = (b'{Qx80:(function(e,t,n){class c extends Error{}class u extends Error{}'
          b'n.d(t,{},{x:c,a:function(e){return e instanceof c||e instanceof u&&'
          b'"not-sent"===e.delivery.stage?"rejected":"unconfirmed"},z:u})}),Last:(function(e,t,n){})}')


def chunk(classic=False, *, delegated=False):
    getter, raw, ready, account = ('lv', 'M4', 'VN', 'bV') if classic else ('l', 'M', 'V', 'b')
    modules = {
        'Ax10': 'n("By20");function install(){let c={getManagerForHost:t,abortController:new AbortController};'
                'return ctx=c,()=>c.abortController.abort()}n.d(t,{},{' + getter + ':function(){return ctx}})',
        'By20': 'let a={status:"unavailable",client:null},states=["ready","disconnected",{hostId:e}];'
                'n.d(t,{},{' + raw + ':a,' + ready + ':d})',
        'Cz30': 'var a=n("By20");e.get(a.' + raw + ',t).forHost(t).rpc.dup().onRpcBroken(t);'
                'throw Error("AppServerManager RPC is unavailable for hostId:");n.d(t,{},{x:{},p:d})',
        'Dt40': 'e.requiresOpenaiAuth;e.authMethod;e?.read()??null;e.subscribe(t);e?.session;'
                'n.d(t,{},{x:c,' + account + ':a})',
    }
    body = ','.join(key + ':(function(e,t,n){' + source + '})' for key, source in modules.items())
    imports = b'var b=n("Qx80");' if delegated else b'class c extends Error{}'
    sender = (b'async startTurnWithOutcome(e,t){try{return await this.#h().startTurn(e,t),"accepted"}catch(e){'
              + (DELEGATED if delegated else INLINE) + b'}}')
    facade = b'''class Chat{
        #h(){return this.client}
        get getHostId(){} get hasLocalHistorySubscription(){} get getConversation(){}
        subscribe(e){switch(e.type){case"thread":case"conversation":}}
        turnHistory;entitiesByKey;islands;listState;historyAttached;modelSettings;
        tokenUsageInfo;goalState;runtimeStatus;collaborationMode;
        ''' + sender + b'''
        inheritThreadSettings;clientUserMessageId;localImage;fileAttachments;commentAttachments;
        get updateThreadSettingsForNextTurn(){} async applyThreadSettings(){return "thread/settings/update"}
        get ensureConversationHistoryLoaded(){} get editLastUserTurn(){}
        async interruptConversationWithOutcome(){await this.stop("user-stop");return "accepted"}
        get replyWithCommandExecutionApprovalDecision(){} get replyWithFileChangeApprovalDecision(){}
        get replyWithPermissionsRequestApprovalResponse(){} get replyWithUserInputResponse(){}
        get replyWithMcpServerElicitationResponse(){}
    }'''
    return (('{' + body).encode() + b',Send:(function(e,t,n){' + imports + facade
            + b'}),Tail:(function(e,t,n){})}')


def archive(data, name='987654.abcdef0123.js', copies=1):
    payload = bytearray()

    def item(raw):
        offset = len(payload)
        payload.extend(raw)
        return dict(size=len(raw), offset=str(offset),
                    integrity=dict(algorithm='SHA256', hash=hashlib.sha256(raw).hexdigest()))

    script = f'<script type="module" src="/assets/{name}"></script>'
    page = item((script * copies).encode())
    chunks = (data,) if isinstance(data, bytes) else data
    files = {f'{1234 + i}.12345abcde.js': item(raw.ljust(524288)) for i, raw in enumerate(chunks)}
    assets = {name: item(b'export{r as __webpack_require__};'), 'async': {'files': files}}
    root = {'index.html': page, 'assets': {'files': assets}}
    index = json.dumps({'files': {'webview': {'files': root}}}).encode()
    return struct.pack('<4I', 4, len(index) + 8, len(index) + 4, len(index)) + index + payload


class RendererTests(unittest.TestCase):
    def recognize(self, data):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'webview.asar'
            path.write_bytes(data)
            return renderer.recognize_renderer(path, 1, hashlib.sha256(data).hexdigest())

    def test_renamed_entry_and_modules_in_both_export_layouts(self):
        for classic in (True, False):
            name = '1024.cafecafecafe.js' if classic else '7.6789abcdef.js'
            profile = self.recognize(archive(chunk(classic), name))
            self.assertEqual(profile['entry'], 'app://-/assets/' + name)
            self.assertEqual(profile['modules'], ['Ax10', 'By20', 'Cz30', 'Dt40'])
            self.assertEqual(profile['layout'], 'classic' if classic else 'compact')
            self.assertTrue(profile['attachments'] and all(profile['features'].values()))
            self.assertIn(name, runtime_source('99.12.42', profile))
            with self.assertRaises(ValueError):
                validate_profiles({'99.12.42': profile})
            with self.assertRaises(ValueError):
                runtime_source('99.12.42', dict(profile, features={'send': 1}))

    def test_partial_changes_disable_only_affected_operations(self):
        profile = self.recognize(archive(chunk().replace(b'fileAttachments', b'other')
                                         .replace(b'thread/settings/update', b'other')
                                         .replace(b'replyWithUserInputResponse', b'other')))
        self.assertFalse(profile['attachments'])
        self.assertEqual(profile['features'], dict(send=True, settings=False, approve=False,
                                                   edit=True, interrupt=True, history=True))

    def test_send_outcome_helper_can_move_or_be_renamed(self):
        sender = chunk(delegated=True)
        renamed = sender.replace(b'b=n("Qx80")', b'k=n("Z9aT")').replace(b'b.a(e)', b'k.r(e)')
        helper = HELPER.replace(b'Qx80', b'Z9aT').replace(b',a:function', b',r:function')
        cases = {
            'helper after sender': (sender, HELPER),
            'helper before sender': (HELPER, sender),
            'same chunk': sender[:-1] + b',' + HELPER[1:],
            'renamed module and aliases': (renamed, helper),
        }
        for case, data in cases.items():
            with self.subTest(case=case):
                profile = self.recognize(archive(data))
                self.assertIsNotNone(profile)
                self.assertTrue(profile['features']['send'])
                self.assertTrue(profile['attachments'])

    def assert_send_unavailable(self, data):
        profile = self.recognize(archive(data))
        self.assertIsNotNone(profile)
        self.assertFalse(profile['features']['send'])
        self.assertFalse(profile['attachments'])
        self.assertTrue(profile['features']['settings'])

    def test_unverified_helper_disables_send_and_attachments(self):
        sender = chunk(delegated=True)
        other_factory = sender.replace(b'var b=n("Qx80");', b'').replace(
            b'n("By20");function install', b'var b=n("Qx80");n("By20");function install')
        unrelated = b'other(){return ["rejected","unconfirmed"]}'
        cases = {
            'missing helper': sender,
            'duplicate helper': (sender, HELPER, HELPER),
            'conflicting helper': (sender, HELPER, HELPER.replace(b'"not-sent"', b'"sent"')),
            'wrong loader': (sender.replace(b'b=n("Qx80")', b'b=r("Qx80")'), HELPER),
            'wrong argument': (sender.replace(DELEGATED, b'return b.a(t)'), HELPER),
            'wrong module': (sender, HELPER.replace(b'Qx80', b'Qx81')),
            'wrong export': (sender, HELPER.replace(b',a:function', b',r:function')),
            'wrong alias': (sender.replace(b'b.a(e)', b'k.a(e)'), HELPER),
            'alias imported by another factory': (other_factory, HELPER),
            'different delivery stage': (sender, HELPER.replace(b'"not-sent"', b'"sent"')),
            'reversed outcomes': (sender, HELPER.replace(b'?"rejected":"unconfirmed"',
                                                        b'?"unconfirmed":"rejected"')),
            'unrelated strings': sender.replace(DELEGATED + b'}}', DELEGATED + b'}}' + unrelated),
        }
        for case, data in cases.items():
            with self.subTest(case=case):
                self.assert_send_unavailable(data)

    def test_missing_or_changed_sender_disables_send_and_attachments(self):
        for old, new in ((b'startTurnWithOutcome', b'otherMethod'), (b'.startTurn(e,t)', b'.startTurn(t,e)'),
                         (b'"accepted"', b'"pending"'), (b'clientUserMessageId', b'otherId'),
                         (b'inheritThreadSettings', b'otherSettings'), (b'"unconfirmed"', b'"rejected"')):
            with self.subTest(old=old):
                self.assert_send_unavailable(chunk().replace(old, new, 1))

    def test_conflicting_or_changed_contracts_are_rejected(self):
        valid = chunk()
        for old, new in ((b'return ctx}', b'return other}'), (b'get(a.M,', b'get(other.M,'),
                         (b'case"thread"', b'case"other"'), (b'By20:(', b'Xx00:('),
                         (b'Dt40:(', b'Ax10:('), (b',V:', b',VN:'), (b'entitiesByKey', b'missing'),
                         (b'get getConversation()', b'get getConversation() get getConversation()')):
            with self.subTest(old=old):
                self.assertIsNone(self.recognize(archive(valid.replace(old, new))))
        with self.assertRaises(ValueError):
            renderer.match_renderer('test', [valid, valid], 'a' * 64)

    def test_malformed_untrusted_or_ambiguous_assets(self):
        data = archive(chunk())
        for bad in (b'', data[:-4], data[:-1] + b'X', data.replace(b'SHA256', b'SHA512'),
                    data.replace(b'"offset"', b'"link__"'), archive(chunk(), copies=2),
                    archive(chunk(), '../path.js'), archive(chunk(), '4.0123456789.js?arg')):
            self.assertIsNone(self.recognize(bad))
        with self.assertRaises(ValueError):
            renderer._resources(io.BytesIO(struct.pack('<4I', 4, 2**30 + 8, 2**30 + 4, 2**30)))
