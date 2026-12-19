"""Real loopback HTTP/WebSocket transport tests; no installed app is touched."""
import asyncio
import json
import threading
import time
import unittest
from unittest.mock import Mock, patch

from aiohttp import web

from bridge.clients.codex.desktop_cdp import ModernDesktopIPC, REVIEWED_VERSION
from bridge.desktop_compatibility import REVIEWED_DESKTOP_VERSIONS
from bridge.clients.codex.ipc import IPCConnectionError, IPCError


CHAT = "12345678-1234-1234-1234-123456789abc"


def eventually(predicate, timeout=2):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(.01)
    return False


class FakeDesktop:
    def __init__(self):
        self.loop = asyncio.new_event_loop()
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.commands = []
        self.list_count = 0
        self.targets = None
        self.contexts = [
            {"id": 7, "uniqueId": "isolated", "auxData": {"isDefault": False, "frameId": "main"}},
            {"id": 9, "uniqueId": "main-unique", "auxData": {"isDefault": True, "frameId": "main"}},
        ]
        self.ws = None
        self.generation = None
        self.binding = None
        self.app_version = REVIEWED_VERSION
        self.request_error = None
        self.install_error = None
        self.drop_request = False
        self.cold = False
        self.reject_method = None
        self.redirect_ws = False
        self.unexpected_requests = 0
        self.thread.start()
        if not self.ready.wait(3):
            raise RuntimeError("Fake server did not start")

    def run(self):
        asyncio.set_event_loop(self.loop)
        self.loop.run_until_complete(self.start())
        self.ready.set()
        self.loop.run_forever()
        self.loop.run_until_complete(self.runner.cleanup())
        self.loop.close()

    async def start(self):
        app = web.Application()
        app.router.add_get("/json/list", self.list_targets)
        app.router.add_get("/devtools/page/main-target", self.websocket)
        app.router.add_get("/unexpected", self.unexpected)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]

    def target(self):
        return {"type": "page", "id": "main-target", "url": "app://-/index.html#/threads/test",
                "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.port}/devtools/page/main-target"}

    async def list_targets(self, request):
        self.list_count += 1
        return web.json_response(self.targets if self.targets is not None else [self.target()])

    async def unexpected(self, request):
        self.unexpected_requests += 1
        return web.Response(status=400)

    def status(self):
        return {"ready": True, "version": 1, "appVersion": self.app_version,
                "capabilities": dict.fromkeys(('send', 'settings', 'attachments', 'edit', 'interrupt', 'history', 'approve'), True),
                "generation": self.generation, "hostId": "local",
                "ownerId": "gaoge-runtime:" + self.generation}

    async def event(self, method, params):
        await self.ws.send_json({"method": method, "params": params})

    def emit(self, method, params):
        asyncio.run_coroutine_threadsafe(self.event(method, params), self.loop).result(2)

    def snapshot(self, *, revision=1, generation=None, context=9, binding=None, chat=CHAT):
        self.emit("Runtime.bindingCalled", {
            "name": binding or self.binding, "executionContextId": context,
            "payload": json.dumps({
                "type": "snapshot", "generation": generation or self.generation,
                "conversationId": chat, "revision": revision, "state": {"id": chat, "turns": []},
            }),
        })

    @staticmethod
    def args(expression, name):
        text = expression.split("globalThis.__gaogeMobileDesktopV1." + name + "(", 1)[1]
        args = []
        decoder = json.JSONDecoder()
        while not text.startswith(")"):
            value, length = decoder.raw_decode(text)
            args.append(value)
            text = text[length:]
            if text.startswith(","):
                text = text[1:]
        return args

    async def evaluate(self, command):
        expression = command["params"]["expression"]
        if "globalThis.installGaogeMobileDesktop(" in expression:
            text = expression.rsplit("globalThis.installGaogeMobileDesktop(", 1)[1]
            options, _ = json.JSONDecoder().raw_decode(text)
            self.generation, self.binding = options["generation"], options["bindingName"]
            self.app_version = options["appVersion"]
            if self.install_error:
                return {"ok": False, "error": self.install_error}
            return {"ok": True, "value": self.status()}
        if "globalThis.__gaogeMobileDesktopV1.status(" in expression:
            return {"ok": True, "value": self.status()}
        if "globalThis.__gaogeMobileDesktopV1.follow(" in expression:
            chat = self.args(expression, "follow")[0]
            if not self.cold:
                await self.event("Runtime.bindingCalled", {
                    "name": self.binding, "executionContextId": 9,
                    "payload": json.dumps({"type": "snapshot", "generation": self.generation,
                                           "conversationId": chat, "revision": 1,
                                           "state": {"id": chat, "turns": []}}),
                })
            return {"ok": True, "value": {"ownerId": self.status()["ownerId"],
                    "conversationId": chat, "revision": 0 if self.cold else 1, "pending": self.cold}}
        if "globalThis.__gaogeMobileDesktopV1.request(" in expression:
            method, params = self.args(expression, "request")
            if self.request_error:
                return {"ok": False, "error": self.request_error}
            if method == "thread-owner-discovery":
                if self.cold:
                    return {"ok": False, "error": {
                        "code": "desktop_conversation_unavailable", "message": "Cold chat"}}
                return {"ok": True, "value": {"ownerId": self.status()["ownerId"]}}
            return {"ok": True, "value": {"status": "accepted"}}
        return {"ok": True}

    async def websocket(self, request):
        if self.redirect_ws:
            raise web.HTTPFound("/unexpected")
        self.ws = web.WebSocketResponse()
        await self.ws.prepare(request)
        async for message in self.ws:
            command = json.loads(message.data)
            self.commands.append(command)
            method = command["method"]
            if method == self.reject_method:
                await self.ws.send_json({"id": command["id"], "error": {"message": "Rejected"}})
                continue
            result = {}
            if method == "Page.getFrameTree":
                result = {"frameTree": {"frame": {"id": "main", "url": "app://-/index.html"}}}
            elif method == "Runtime.enable":
                for context in self.contexts:
                    await self.event("Runtime.executionContextCreated", {"context": context})
            elif method == "Runtime.evaluate":
                if self.drop_request and ".request(" in command["params"]["expression"]:
                    continue
                result = {"result": {"type": "object", "value": await self.evaluate(command)}}
            await self.ws.send_json({"id": command["id"], "result": result})
        return self.ws

    def close(self):
        if self.ws is not None and not self.ws.closed:
            asyncio.run_coroutine_threadsafe(self.ws.close(), self.loop).result(2)
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(3)


class ModernDesktopTests(unittest.TestCase):
    def setUp(self):
        self.server = FakeDesktop()
        self.events = []
        self.disconnected = Mock()
        self.verify = Mock(return_value=True)
        self.config = {"version": REVIEWED_VERSION, "port": self.server.port, "pid": 77,
                       "executable": r"C:\Program Files\Codex\Codex.exe", "processIdentity": "creation-1"}
        self.client = ModernDesktopIPC(self.config, self.events.append, self.disconnected,
                                       verify=self.verify)
        self.source_patch = patch("bridge.clients.codex.desktop_cdp.runtime_source",
                                  return_value="/* packaged installer */")
        self.source_patch.start()

    def tearDown(self):
        self.client.close()
        self.server.close()
        self.source_patch.stop()

    def connect_follow(self):
        self.client.connect()
        self.client.follow(CHAT, None)
        self.assertTrue(eventually(lambda: len(self.events) == 1))

    def requests(self):
        return [c for c in self.server.commands if c["method"] == "Runtime.evaluate"
                and ".request(" in c["params"]["expression"]]

    def test_uses_only_main_unique_context_and_private_snapshot_schema(self):
        self.connect_follow()
        binding = next(c for c in self.server.commands if c["method"] == "Runtime.addBinding")
        self.assertEqual(binding["params"]["executionContextId"], 9)
        for command in self.server.commands:
            if command["method"] == "Runtime.evaluate":
                self.assertEqual(command["params"]["uniqueContextId"], "main-unique")
                self.assertNotIn("contextId", command["params"])
        event = self.events[0]
        self.assertEqual(event["method"], "gaoge-desktop-state-changed")
        self.assertEqual(event["version"], 1)
        self.assertEqual(event["sourceClientId"], self.client.client_id)
        self.assertEqual(event["params"]["change"]["type"], "snapshot")
        self.assertEqual(self.client.owner(CHAT), self.client.client_id)
        result = self.client.request("thread-follower-start-turn", {"conversationId": CHAT},
                                     target=self.client.client_id)
        self.assertEqual(result["result"], {"status": "accepted"})

    def test_unverified_or_unknown_version_never_contacts_endpoint(self):
        for replacement in ({"version": "future"}, {"version": []}, {"port": True}, {"pid": 0}):
            self.client.config = {**self.config, **replacement}
            with self.assertRaises(IPCConnectionError):
                self.client.connect()
        self.client.config = self.config
        self.verify.return_value = False
        with self.assertRaises(IPCConnectionError):
            self.client.connect()
        self.assertEqual(self.server.list_count, 0)

    def test_each_reviewed_version_is_passed_to_and_bound_to_the_runtime(self):
        for version in sorted(REVIEWED_DESKTOP_VERSIONS):
            with self.subTest(version=version):
                client = ModernDesktopIPC({**self.config, "version": version},
                                          verify=self.verify)
                try:
                    client.connect()
                    self.assertEqual(self.server.app_version, version)
                    self.assertIsNotNone(client.client_id)
                    client._validate_status(self.server.status())
                    mismatched = {**self.server.status(), "appVersion": "99.9999.99999"}
                    with self.assertRaises(IPCError):
                        client._validate_status(mismatched)
                finally:
                    client.close()

    def test_ambiguous_or_external_targets_fail_before_install(self):
        for targets in (
            [self.server.target(), self.server.target()],
            [{**self.server.target(), "webSocketDebuggerUrl": "ws://example.com:80/devtools/page/main-target"}],
            [{**self.server.target(), "url": "https://example.com/"}],
            [{**self.server.target(), "webSocketDebuggerUrl":
              f"ws://127.0.0.1:{self.server.port}/devtools/browser/main-target"}],
        ):
            self.server.targets = targets
            with self.assertRaises(IPCConnectionError):
                self.client.connect()
            self.client.allow_retry()
        self.assertEqual(self.server.commands, [])

    def test_auxiliary_window_is_excluded(self):
        self.server.targets = [self.server.target(), {
            **self.server.target(), "url": "app://-/index.html?initialRoute=%2Fsettings"}]
        self.client.connect()
        self.assertIsNotNone(self.client.client_id)

    def test_websocket_upgrade_redirect_is_rejected(self):
        self.server.redirect_ws = True
        with self.assertRaises(IPCConnectionError):
            self.client.connect()
        self.assertEqual(self.server.unexpected_requests, 0)

    def test_missing_unique_context_and_cdp_rejection_are_preinstall_failures(self):
        self.server.contexts[1].pop("uniqueId")
        with self.assertRaises(IPCConnectionError):
            self.client.connect()
        self.assertFalse(any(c["method"] == "Runtime.evaluate" for c in self.server.commands))
        self.client.allow_retry()
        self.server.contexts[1]["uniqueId"] = "main-unique"
        self.server.reject_method = "Page.enable"
        with self.assertRaises(IPCConnectionError):
            self.client.connect()

    def test_install_failure_is_never_reported_as_safe_connection_retry(self):
        self.server.install_error = {"code": "desktop_runtime_incompatible", "message": "Wrong entry"}
        with self.assertRaises(IPCError) as caught:
            self.client.connect()
        self.assertNotIsInstance(caught.exception, IPCConnectionError)
        count = len(self.server.commands)
        with self.assertRaises(IPCError):
            self.client.connect()
        self.assertEqual(len(self.server.commands), count)

    def test_stale_context_generation_duplicate_and_unfollowed_snapshots_are_ignored(self):
        self.connect_follow()
        self.server.snapshot(revision=2, context=7)
        self.server.snapshot(revision=2, generation="old-generation")
        self.server.snapshot(revision=2, binding="__gaogeOther")
        self.server.snapshot(revision=1)
        self.server.snapshot(revision=2)
        self.assertTrue(eventually(lambda: len(self.events) == 2))
        self.client.follow(CHAT, None, enabled=False)
        self.server.snapshot(revision=3)
        time.sleep(.05)
        self.assertEqual(len(self.events), 2)

    def test_context_replacement_immediately_blocks_old_writes(self):
        self.connect_follow()
        self.server.emit("Runtime.executionContextCreated", {"context": {
            "id": 9, "uniqueId": "replacement", "auxData": {"isDefault": True, "frameId": "main"}}})
        self.assertTrue(eventually(lambda: self.client.client_id is None))
        with self.assertRaises(IPCError):
            self.client.request("thread-follower-start-turn", {"conversationId": CHAT})
        self.assertEqual(self.requests(), [])
        self.assertTrue(eventually(lambda: self.disconnected.call_count == 1))

    def test_timeout_reports_unknown_and_does_not_replay(self):
        self.connect_follow()
        self.server.drop_request = True
        with self.assertRaises(IPCError) as caught:
            self.client.request("thread-follower-start-turn", {"conversationId": CHAT}, timeout=.05)
        self.assertNotIsInstance(caught.exception, IPCConnectionError)
        self.assertEqual(caught.exception.code, "desktop_outcome_unknown")
        with self.assertRaises(IPCError):
            self.client.request("thread-follower-start-turn", {"conversationId": CHAT})
        self.assertEqual(len(self.requests()), 1)

    def test_context_destruction_fails_pending_write_without_waiting_or_replay(self):
        self.connect_follow()
        self.server.drop_request = True
        outcomes = []

        def write():
            try:
                self.client.request("thread-follower-start-turn", {"conversationId": CHAT}, timeout=3)
            except Exception as error:
                outcomes.append(error)

        worker = threading.Thread(target=write)
        worker.start()
        self.assertTrue(eventually(lambda: len(self.requests()) == 1))
        self.server.emit("Runtime.executionContextDestroyed", {"executionContextId": 9})
        worker.join(1)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(outcomes), 1)
        self.assertIsInstance(outcomes[0], IPCError)
        self.assertNotIsInstance(outcomes[0], IPCConnectionError)
        self.assertEqual(len(self.requests()), 1)

    def test_slow_callbacks_overflow_disconnects_instead_of_unbounded_buffering(self):
        entered, released = threading.Event(), threading.Event()

        def callback(event):
            entered.set()
            released.wait(3)

        self.client.on_event = callback
        self.client.connect()
        self.client.follow(CHAT, None)
        self.assertTrue(entered.wait(1))
        try:
            for revision in range(2, self.client.MAX_EVENTS + 5):
                self.server.snapshot(revision=revision)
            self.assertTrue(eventually(lambda: self.client.client_id is None))
            self.assertLessEqual(self.client._events.qsize(), self.client.MAX_EVENTS)
        finally:
            released.set()
        self.assertTrue(eventually(lambda: self.disconnected.call_count == 1))

    def test_identity_is_revalidated_before_operation_and_retry_never_throws(self):
        self.connect_follow()
        self.verify.return_value = False
        with self.assertRaises(IPCError):
            self.client.request("thread-follower-start-turn", {"conversationId": CHAT})
        self.assertEqual(self.requests(), [])
        self.client.allow_retry()
        self.assertIsNone(self.client.client_id)

    def test_allow_retry_from_ready_invalid_identity_is_nonthrowing(self):
        self.client.connect()
        self.verify.return_value = False
        self.client.allow_retry()
        self.assertIsNone(self.client.client_id)

    def test_remote_host_or_owner_mismatch_never_evaluates_request(self):
        self.client.connect()
        for kwargs in ({"host": "ssh-host"}, {"target": "old-owner"}):
            with self.assertRaises(IPCError):
                self.client.request("thread-follower-start-turn", {"conversationId": CHAT}, **kwargs)
        with self.assertRaises(IPCError):
            self.client.follow(CHAT, "old-owner")
        self.assertEqual(self.requests(), [])

    def test_cold_follow_keeps_subscription_for_later_snapshot(self):
        self.server.cold = True
        self.client.connect()
        result = self.client.follow(CHAT, None)
        self.assertTrue(result["pending"])
        self.assertEqual(self.events, [])
        with self.assertRaisesRegex(IPCError, "^no-client-found$"):
            self.client.owner(CHAT)
        self.server.snapshot()
        self.assertTrue(eventually(lambda: len(self.events) == 1))
        self.assertIsNotNone(self.client.client_id)

    def test_unsupported_runtime_request_does_not_disconnect(self):
        self.connect_follow()
        self.server.request_error = {"code": "desktop_operation_unsupported", "message": "Unsupported"}
        with self.assertRaisesRegex(IPCError, "Unsupported"):
            self.client.request("thread-follower-steer-turn", {"conversationId": CHAT})
        self.assertIsNotNone(self.client.client_id)

    def test_full_history_and_start_respect_existing_caller_timeouts(self):
        self.connect_follow()
        for method, timeout in (("thread-follower-load-complete-history", 180),
                                ("thread-follower-start-turn", 90)):
            self.client.request(method, {"conversationId": CHAT}, timeout=timeout)
            self.assertEqual(self.requests()[-1]["params"]["timeout"], timeout * 1000)

    def test_explicit_retry_uses_new_generation_without_replaying_old_write(self):
        self.connect_follow()
        old_generation = self.server.generation
        self.server.emit("Runtime.executionContextsCleared", {})
        self.assertTrue(eventually(lambda: self.client.client_id is None))
        self.client.allow_retry()
        self.client.connect()
        self.assertNotEqual(self.server.generation, old_generation)
        self.assertEqual(self.requests(), [])

    def test_explicit_close_cleans_runtime_and_stops_threads(self):
        self.client.connect()
        self.client.close()
        self.assertFalse(self.client._thread.is_alive())
        self.assertFalse(self.client._callback_thread.is_alive())
        self.assertTrue(any(".close(" in c["params"].get("expression", "")
                            for c in self.server.commands))

    def test_close_does_not_evaluate_after_process_identity_changes(self):
        self.client.connect()
        self.verify.return_value = False
        self.client.close()
        self.assertFalse(any(".close(" in c["params"].get("expression", "")
                             for c in self.server.commands))


if __name__ == "__main__":
    unittest.main()
