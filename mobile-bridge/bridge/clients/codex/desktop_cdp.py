"""A local-only, identity-bound adapter to the running desktop renderer.

Discovery owns process verification. This module never launches an application,
opens a debug port, creates a target, or replays a request after losing a reply.
"""
import asyncio
from concurrent.futures import TimeoutError as FutureTimeoutError
import json
import logging
import math
import queue
import threading
from urllib.parse import parse_qsl, urlsplit
import uuid

import aiohttp

from bridge.clients.codex.ipc import IPCConnectionError, IPCError
from bridge.desktop_compatibility import BUILDS, DEFAULT_VERSION, runtime_source


REVIEWED_VERSION = DEFAULT_VERSION
_LOG = logging.getLogger(__name__)


def _error(message, code="desktop_disconnected"):
    error = IPCError(message)
    error.code = code
    return error


def _main_url(value):
    if not isinstance(value, str):
        return False
    try:
        url = urlsplit(value)
        return (url.scheme == "app" and url.netloc == "-"
                and url.path == "/index.html"
                and not any(key.lower() == "initialroute"
                            for key, _ in parse_qsl(url.query, keep_blank_values=True)))
    except ValueError:
        return False


class ModernDesktopIPC:
    MAX_FRAME = 16 * 1024 * 1024
    MAX_DISCOVERY = 2 * 1024 * 1024
    MAX_PENDING = 32
    MAX_EVENTS = 64
    SETUP_TIMEOUT = 10
    METHODS = frozenset({
        "thread-owner-discovery", "thread-follower-start-turn",
        "thread-follower-edit-last-user-turn", "thread-follower-update-thread-settings",
        "thread-follower-load-complete-history", "thread-follower-steer-turn",
        "thread-follower-interrupt-turn", "thread-follower-command-approval-decision",
        "thread-follower-file-approval-decision",
        "thread-follower-permissions-request-approval-response",
        "thread-follower-submit-user-input",
        "thread-follower-submit-mcp-server-elicitation-response",
    })

    def __init__(self, config, on_event=None, on_disconnect=None, *, verify=None):
        self.config = dict(config)
        self.capabilities = None
        self.path = f"desktop-cdp:{self.config.get('pid')}:{self.config.get('port')}"
        self.on_event = on_event or (lambda event: None)
        self.on_disconnect = on_disconnect or (lambda: None)
        self._verify = verify
        self.client_id = None
        self._lock = threading.RLock()
        self._connect_lock = threading.Lock()
        self._loop = None
        self._thread = None
        self._callback_thread = None
        self._events = queue.Queue(self.MAX_EVENTS)
        self._closed = False
        self._ready = False
        self._failure = None
        self._active = False
        self._install_started = False
        self._generation = None
        self._binding = None
        self._session = None
        self._ws = None
        self._reader = None
        self._heartbeat = None
        self._next_id = 0
        self._pending = {}
        self._contexts = {}
        self._context_id = None
        self._context_unique = None
        self._main_frame = None
        self._context_changed = None
        self._following = {}
        self._disconnect_queued = False

    def _trusted(self):
        if (not isinstance(self.config.get("version"), str)
                or (self.config["version"] not in BUILDS and not self.config.get("profile"))
                or type(self.config.get("port")) is not int
                or not 1 <= self.config["port"] <= 65535
                or type(self.config.get("pid")) is not int
                or self.config["pid"] <= 0
                or not isinstance(self.config.get("executable"), str)
                or not self.config["executable"]
                or not self.config.get("processIdentity")):
            return False
        try:
            if self._verify is not None:
                return self._verify(dict(self.config)) is True
            from bridge.platforms.windows.codex_cdp import verify_codex_cdp
            return verify_codex_cdp(dict(self.config)) is True
        except Exception:
            return False

    def _connection_failure(self, message, code="desktop_cdp_unavailable"):
        if self._install_started:
            return _error(message, code)
        return IPCConnectionError(message, code, retryable=False, stage="desktop-cdp")

    def _check_identity(self):
        if self._trusted():
            return
        error = self._connection_failure(
            "无法验证当前 Codex 桌面进程、版本或本地调试通道，请重新连接。",
            "desktop_identity_changed")
        with self._lock:
            self.client_id = None
            self._ready = False
            self._failure = error
            if self._loop and self._loop.is_running():
                self._loop.call_soon_threadsafe(self._invalidate, error)
        raise error

    def _start_loop(self):
        if self._loop and self._loop.is_running():
            return
        self._loop = asyncio.new_event_loop()
        started = threading.Event()

        def run():
            asyncio.set_event_loop(self._loop)
            self._loop.call_soon(started.set)
            self._loop.run_forever()
            tasks = asyncio.all_tasks(self._loop)
            for task in tasks:
                task.cancel()
            if tasks:
                self._loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
            self._loop.close()

        self._thread = threading.Thread(target=run, name="desktop-cdp", daemon=True)
        self._thread.start()
        started.wait(2)
        self._callback_thread = threading.Thread(
            target=self._dispatch, name="desktop-cdp-events", daemon=True)
        self._callback_thread.start()

    def _run(self, coroutine, timeout):
        loop = self._loop
        if loop is None or not loop.is_running() or self._closed:
            coroutine.close()
            raise _error("桌面连接已关闭，请重新连接。")
        future = asyncio.run_coroutine_threadsafe(coroutine, loop)
        try:
            return future.result(timeout=timeout)
        except FutureTimeoutError as exc:
            future.cancel()
            error = self._connection_failure(
                "桌面响应超时；操作可能已提交，请查看会话后再决定是否重发。",
                "desktop_outcome_unknown")
            loop.call_soon_threadsafe(self._invalidate, error)
            raise error from exc

    def connect(self):
        with self._connect_lock:
            self._check_identity()
            if self._ready:
                return
            if self._failure is not None:
                raise self._failure
            if self._closed:
                raise _error("桌面连接已关闭，请重新连接。")
            self._start_loop()
            try:
                self._run(self._connect(), self.SETUP_TIMEOUT + 2)
            except IPCError:
                raise
            except Exception as exc:
                error = self._connection_failure("无法连接已验证的 Codex 桌面窗口。")
                self._failure = error
                raise error from exc

    def allow_retry(self):
        with self._connect_lock:
            if self._closed:
                return
            if self._ready and self._trusted():
                return
            if self._loop and self._loop.is_running():
                try:
                    self._loop.call_soon_threadsafe(
                        self._invalidate, _error("桌面连接已重置，请重新连接。"))
                    self._run(self._shutdown_connection(), 3)
                except Exception:
                    pass
            self.client_id = None
            self._ready = False
            self._failure = None
            self._install_started = False

    async def _connect(self):
        await self._shutdown_connection()
        self._generation = uuid.uuid4().hex
        self._binding = "__gaogeMobileBinding_" + self._generation
        self._disconnect_queued = False
        self._contexts = {}
        self._context_changed = asyncio.Event()
        self._context_id = self._context_unique = self._main_frame = None
        self._following = {}
        self._install_started = False
        self._active = True
        try:
            async with asyncio.timeout(self.SETUP_TIMEOUT):
                trace = aiohttp.TraceConfig()

                async def reject_redirect(*_args):
                    raise ValueError("Desktop endpoints must not redirect")

                trace.on_request_redirect.append(reject_redirect)
                self._session = aiohttp.ClientSession(
                    trust_env=False, timeout=aiohttp.ClientTimeout(total=5),
                    trace_configs=[trace])
                url = f"http://127.0.0.1:{self.config['port']}/json/list"
                async with self._session.get(url, allow_redirects=False) as response:
                    if response.status != 200:
                        raise ValueError("Target listing rejected")
                    data = bytearray()
                    async for chunk in response.content.iter_chunked(65536):
                        data.extend(chunk)
                        if len(data) > self.MAX_DISCOVERY:
                            raise ValueError("Target listing too large")
                    targets = json.loads(data)
                endpoint = self._select_target(targets)
                self._ws = await self._session.ws_connect(
                    endpoint, max_msg_size=self.MAX_FRAME, autoclose=True, autoping=True,
                    timeout=aiohttp.ClientWSTimeout(ws_close=1))
                self._reader = asyncio.create_task(self._read())
                await self._command("Page.enable")
                tree = await self._command("Page.getFrameTree")
                frame = tree["frameTree"]["frame"]
                if not _main_url(frame.get("url")) or not isinstance(frame.get("id"), str):
                    raise ValueError("Main frame changed")
                self._main_frame = frame["id"]
                await self._command("Runtime.enable")
                await self._pin_context()
                await self._command("Runtime.addBinding", {
                    "name": self._binding, "executionContextId": self._context_id})
                version = self.config["version"]
                script = runtime_source(version, BUILDS.get(version) or self.config["profile"])
                self._install_started = True
                options = json.dumps({"bindingName": self._binding,
                                      "generation": self._generation,
                                      "appVersion": self.config["version"]})
                status = await self._evaluate(
                    script + "\n;await globalThis.installGaogeMobileDesktop(" + options + ")",
                    statement=True)
                self._validate_status(status)
                if not self._active:
                    raise self._failure or _error("桌面窗口已变化，请重新连接。")
                with self._lock:
                    self.client_id = "gaoge-runtime:" + self._generation
                    self._ready = True
                self._heartbeat = asyncio.create_task(self._keepalive())
        except asyncio.CancelledError:
            self._invalidate(self._connection_failure(
                "桌面连接初始化超时；请重新连接。", "desktop_outcome_unknown"))
            await self._shutdown_connection()
            raise
        except Exception as exc:
            if not self._install_started:
                error = IPCConnectionError(
                    "Codex 桌面窗口接入失败，请检查桌面版本和本地调试通道后重新连接。",
                    "desktop_cdp_unavailable", retryable=False, stage="desktop-cdp")
            else:
                error = exc if isinstance(exc, IPCError) else self._connection_failure(
                    "Codex 桌面窗口接入失败，请检查桌面版本和本地调试通道后重新连接。")
            self._invalidate(error)
            await self._shutdown_connection()
            raise error from exc

    def _select_target(self, targets):
        if not isinstance(targets, list):
            raise ValueError("Invalid target list")
        candidates = [item for item in targets if isinstance(item, dict)
                      and item.get("type") == "page" and _main_url(item.get("url"))]
        if len(candidates) != 1:
            raise ValueError("Expected exactly one desktop main window")
        target = candidates[0]
        identifier = target.get("id")
        if not isinstance(identifier, str) or not identifier or "/" in identifier:
            raise ValueError("Invalid target identity")
        endpoint = urlsplit(target.get("webSocketDebuggerUrl", ""))
        if (endpoint.scheme != "ws" or endpoint.hostname not in ("127.0.0.1", "localhost", "::1")
                or endpoint.port != self.config["port"]
                or endpoint.username is not None or endpoint.password is not None
                or endpoint.query or endpoint.fragment
                or endpoint.path != "/devtools/page/" + identifier):
            raise ValueError("Target endpoint is not local to the verified process")
        return f"ws://127.0.0.1:{self.config['port']}{endpoint.path}"

    async def _pin_context(self):
        async with asyncio.timeout(3):
            while True:
                self._context_changed.clear()
                candidates = [context for context in self._contexts.values()
                              if context.get("auxData", {}).get("isDefault") is True
                              and context.get("auxData", {}).get("frameId") == self._main_frame]
                if len(candidates) > 1:
                    raise ValueError("Ambiguous main execution context")
                if candidates:
                    context = candidates[0]
                    if (type(context.get("id")) is not int
                            or not isinstance(context.get("uniqueId"), str)
                            or not context["uniqueId"]):
                        raise ValueError("Execution context has no unique identity")
                    self._context_id, self._context_unique = context["id"], context["uniqueId"]
                    return
                if not self._active:
                    raise self._failure or _error("桌面上下文已关闭。")
                await self._context_changed.wait()

    async def _command(self, method, params=None, *, timeout=5):
        if not self._active or self._ws is None or self._ws.closed:
            raise self._failure or self._connection_failure("桌面连接已断开，请重新连接。")
        if len(self._pending) >= self.MAX_PENDING:
            raise _error("桌面请求过多，请稍后重试。", "desktop_busy")
        self._next_id += 1
        identifier = self._next_id
        future = asyncio.get_running_loop().create_future()
        self._pending[identifier] = future
        try:
            await self._ws.send_json({"id": identifier, "method": method, "params": params or {}})
            return await asyncio.wait_for(future, timeout=timeout)
        finally:
            self._pending.pop(identifier, None)
            if not future.done():
                future.cancel()

    async def _evaluate(self, expression, *, timeout=5, statement=False):
        if not self._context_unique or not self._active:
            raise self._failure or _error("桌面执行上下文已变化，请重新连接。")
        if statement:
            # The installation source is trusted package data. Return its final
            # awaited expression without evaluating a second context.
            prefix, final = expression.rsplit("\n;await ", 1)
            body = prefix + "\n;return {ok:true,value:await " + final + "};"
        else:
            body = "return {ok:true,value:await (" + expression + ")};"
        wrapped = ("(async()=>{try{" + body
                   + "}catch(e){return {ok:false,error:{code:String(e?.code||'desktop_runtime_failed'),"
                   "message:String(e?.message||'桌面操作失败')}}}})()")
        result = await self._command("Runtime.evaluate", {
            "expression": wrapped, "uniqueContextId": self._context_unique,
            "awaitPromise": True, "returnByValue": True,
            "timeout": max(1, int(timeout * 1000)),
        }, timeout=timeout)
        if result.get("exceptionDetails"):
            raise _error("桌面适配器执行失败，请重新连接。", "desktop_runtime_incompatible")
        value = result.get("result", {}).get("value")
        if not isinstance(value, dict) or type(value.get("ok")) is not bool:
            raise _error("桌面适配器返回格式不兼容。", "desktop_runtime_incompatible")
        if not value["ok"]:
            detail = value.get("error", {})
            code = detail.get("code", "desktop_runtime_failed")
            message = detail.get("message", "桌面操作失败。")
            raise _error(str(message)[:2000], str(code)[:100])
        return value.get("value")

    def _validate_status(self, status):
        if (not isinstance(status, dict) or status.get("ready") is not True
                or type(status.get("version")) is not int or status["version"] != 1
                or status.get("appVersion") != self.config["version"]
                or status.get("generation") != self._generation
                or status.get("hostId") != "local"
                or status.get("ownerId") != "gaoge-runtime:" + self._generation):
            raise _error("当前 Codex 桌面适配器身份不匹配，请重新连接。",
                         "desktop_runtime_incompatible")
        caps = status.get('capabilities')
        if (not isinstance(caps, dict) or set(caps) != {
                'send', 'settings', 'attachments', 'edit', 'interrupt', 'history', 'approve'}
                or any(type(value) is not bool for value in caps.values())
                or (self.capabilities is not None and self.capabilities != caps)):
            raise _error('桌面功能已变化，请重新连接。', 'desktop_runtime_incompatible')
        self.capabilities = dict(caps)

    async def _keepalive(self):
        try:
            while self._ready:
                await asyncio.sleep(3)
                status = await self._evaluate("globalThis.__gaogeMobileDesktopV1.status()")
                self._validate_status(status)
        except asyncio.CancelledError:
            pass
        except Exception:
            self._invalidate(_error("桌面会话连接已失效，请重新连接。"))

    async def _read(self):
        try:
            async for message in self._ws:
                if message.type != aiohttp.WSMsgType.TEXT:
                    raise ValueError("Unexpected websocket frame")
                event = json.loads(message.data)
                if not isinstance(event, dict):
                    raise ValueError("Invalid CDP message")
                identifier = event.get("id")
                if type(identifier) is int:
                    future = self._pending.get(identifier)
                    if future is not None and not future.done():
                        if "error" in event:
                            future.set_exception(_error(
                                "桌面调试接口拒绝当前操作，请重新连接。",
                                "desktop_cdp_rejected"))
                        else:
                            future.set_result(event.get("result", {}))
                else:
                    self._protocol_event(event.get("method"), event.get("params", {}))
        except asyncio.CancelledError:
            return
        except Exception as exc:
            _LOG.debug("Desktop CDP reader stopped: %s", type(exc).__name__)
        self._invalidate(self._connection_failure("桌面连接已断开，请重新连接。"))

    def _protocol_event(self, method, params):
        if not isinstance(params, dict) or not self._active:
            return
        if method == "Runtime.executionContextCreated":
            context = params.get("context", {})
            if not isinstance(context, dict) or type(context.get("id")) is not int:
                return
            auxiliary = context.get("auxData", {})
            if not isinstance(auxiliary, dict):
                return
            if (self._context_unique and auxiliary.get("isDefault") is True
                    and auxiliary.get("frameId") == self._main_frame
                    and context.get("uniqueId") != self._context_unique):
                self._invalidate(_error("桌面执行上下文已替换，请重新连接。"))
                return
            self._contexts[context["id"]] = context
            self._context_changed.set()
        elif method == "Runtime.executionContextDestroyed":
            if (self._context_id is not None
                    and (params.get("executionContextId") == self._context_id
                         or params.get("executionContextUniqueId") == self._context_unique)):
                self._invalidate(_error("桌面执行上下文已关闭，请重新连接。"))
            self._contexts.pop(params.get("executionContextId"), None)
        elif method == "Runtime.executionContextsCleared":
            self._contexts.clear()
            if self._context_unique:
                self._invalidate(_error("桌面执行上下文已清除，请重新连接。"))
        elif method in ("Page.frameNavigated", "Page.frameDetached"):
            frame = params.get("frame", {})
            identifier = frame.get("id") if method == "Page.frameNavigated" else params.get("frameId")
            if self._context_unique and identifier == self._main_frame:
                self._invalidate(_error("桌面窗口已导航，请重新连接。"))
        elif method == "Runtime.bindingCalled":
            self._binding_event(params)

    def _binding_event(self, params):
        if (params.get("name") != self._binding
                or params.get("executionContextId") != self._context_id):
            return
        payload = params.get("payload")
        if not isinstance(payload, str) or len(payload) > self.MAX_FRAME:
            return
        try:
            event = json.loads(payload)
        except (ValueError, TypeError):
            return
        if not isinstance(event, dict) or event.get("generation") != self._generation:
            return
        if event.get("type") == "disconnect":
            if (event.get("code") == "desktop_snapshot_incompatible"
                    and (self.config.get("profile") or {}).get("layout")):
                from bridge.platforms.windows.codex_cdp import reject_desktop_contract
                reject_desktop_contract(self.config)
            self._invalidate(_error("桌面窗口、账户或执行器已变化，请重新连接。"))
            return
        identifier, revision, state = event.get("conversationId"), event.get("revision"), event.get("state")
        if (not self._ready or event.get("type") != "snapshot"
                or not isinstance(identifier, str) or identifier not in self._following
                or type(revision) is not int or revision <= self._following[identifier]
                or not isinstance(state, dict) or state.get("id") != identifier):
            return
        self._following[identifier] = revision
        message = {
            "type": "broadcast", "method": "gaoge-desktop-state-changed", "version": 1,
            "sourceClientId": "gaoge-runtime:" + self._generation,
            "params": {"hostId": "local", "conversationId": identifier,
                       "change": {"type": "snapshot", "revision": revision,
                                  "conversationState": state}},
        }
        try:
            self._events.put_nowait(("event", self._generation, message))
        except queue.Full:
            self._invalidate(_error("桌面状态更新过多，请重新连接。", "desktop_event_overflow"))

    def _invalidate(self, error):
        with self._lock:
            active, self._active = self._active, False
            self._ready = False
            self.client_id = None
            if self._failure is None:
                self._failure = error
            self._context_id = self._context_unique = None
            self._following.clear()
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(error)
        if self._context_changed:
            self._context_changed.set()
        if active and self._install_started and not self._disconnect_queued and not self._closed:
            self._disconnect_queued = True
            # An overflow must not hide the disconnect behind obsolete states.
            while True:
                try:
                    self._events.get_nowait()
                except queue.Empty:
                    break
            self._events.put_nowait(("disconnect", self._generation, None))

    def _dispatch(self):
        while True:
            kind, generation, value = self._events.get()
            if kind == "stop":
                return
            if self._closed or generation != self._generation:
                continue
            try:
                if kind == "disconnect":
                    self.on_disconnect()
                elif self._ready:
                    self.on_event(value)
            except Exception:
                _LOG.exception("Desktop CDP callback failed")

    def _require_ready(self, host):
        if host != "local":
            raise _error("此桌面连接只支持当前电脑的本地会话。", "desktop_invalid_params")
        self._check_identity()
        if not self._ready or not self.client_id:
            raise self._failure or _error("桌面连接已断开，请重新连接。")

    async def _invoke(self, method, args, timeout):
        if not self._ready or not self._active:
            raise self._failure or _error("桌面连接已断开，请重新连接。")
        generation = self._generation
        expression = ("globalThis.__gaogeMobileDesktopV1." + method + "("
                      + ",".join(json.dumps(arg, ensure_ascii=True, allow_nan=False) for arg in args)
                      + ")")
        try:
            result = await self._evaluate(expression, timeout=timeout)
            if generation != self._generation or not self._ready or not self._active:
                raise _error("桌面连接已变化；操作结果可能未知，请检查会话后再决定是否重发。",
                             "desktop_outcome_unknown")
            return result
        except asyncio.CancelledError:
            raise
        except IPCError as exc:
            if generation == self._generation and getattr(exc, "code", "") in {
                "desktop_identity_changed", "desktop_disconnected", "desktop_outcome_unknown",
                "desktop_subscription_lost", "desktop_runtime_incompatible", "desktop_cdp_rejected",
            }:
                self._invalidate(exc)
            raise
        except Exception as exc:
            error = _error("桌面响应中断；操作可能已提交，请查看会话后再决定是否重发。",
                           "desktop_outcome_unknown")
            if generation == self._generation:
                self._invalidate(error)
            raise error from exc

    def owner(self, session_id, host="local"):
        self.connect()
        try:
            return self.request("thread-owner-discovery", {
                "hostId": host, "conversationId": session_id}, host=host, timeout=6)["handledByClientId"]
        except IPCError as exc:
            if getattr(exc, "code", "") == "desktop_conversation_unavailable":
                raise _error("no-client-found", "desktop_conversation_unavailable") from exc
            raise

    def follow(self, session_id, owner, enabled=True, host="local"):
        self._require_ready(host)
        if (not isinstance(session_id, str) or not session_id
                or (owner is not None and owner != self.client_id)):
            raise _error("桌面会话所有者已变化，请重新连接。", "desktop_invalid_params")
        return self._run(self._follow(session_id, enabled), 8)

    async def _follow(self, session_id, enabled):
        if not enabled:
            self._following.pop(session_id, None)
            return await self._invoke("unfollow", [session_id], 6)
        fresh = session_id not in self._following
        self._following.setdefault(session_id, -1)
        try:
            result = await self._invoke("follow", [session_id], 6)
            if (not isinstance(result, dict) or result.get("ownerId") != self.client_id
                    or result.get("conversationId") != session_id):
                raise _error("桌面订阅身份不匹配，请重新连接。", "desktop_runtime_incompatible")
            return result
        except Exception:
            if fresh:
                self._following.pop(session_id, None)
            raise

    def request(self, method, params, target=None, host="local", timeout=15):
        self._require_ready(host)
        if (method not in self.METHODS or not isinstance(params, dict)
                or params.get("hostId", "local") != "local"
                or (target is not None and target != self.client_id)):
            raise _error("桌面请求不受支持或会话所有者已变化。", "desktop_invalid_params")
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise _error("桌面请求超时时间无效。", "desktop_invalid_params")
        timeout = min(timeout, 180)
        owner = self.client_id
        result = self._run(self._invoke("request", [method, dict(params)], timeout), timeout + 1)
        if method == "thread-owner-discovery":
            if not isinstance(result, dict) or result.get("ownerId") != owner:
                raise _error("桌面会话所有者不匹配，请重新连接。", "desktop_runtime_incompatible")
        return {"result": result, "resultType": "success", "handledByClientId": owner}

    async def _shutdown_connection(self):
        self._ready = False
        self.client_id = None
        current = asyncio.current_task()
        for task in (self._heartbeat, self._reader):
            if task and task is not current and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self._heartbeat = self._reader = None
        if self._ws is not None:
            await self._ws.close()
            self._ws = None
        if self._session is not None:
            await self._session.close()
            self._session = None
        self._active = False
        self._context_id = self._context_unique = None
        self._following.clear()

    async def _close(self, trusted):
        try:
            if trusted and self._ready and self._active and self._context_unique:
                await self._evaluate("globalThis.__gaogeMobileDesktopV1.close()", timeout=1)
        except Exception:
            pass
        self._invalidate(_error("桌面连接已关闭。"))
        await self._shutdown_connection()

    def close(self):
        with self._connect_lock:
            if self._closed:
                return
            loop = self._loop
            if loop and loop.is_running():
                try:
                    self._run(self._close(self._trusted()), 3)
                except Exception:
                    pass
            self._closed = True
            self.client_id = None
            self._ready = False
            if loop and loop.is_running():
                loop.call_soon_threadsafe(loop.stop)
            if self._thread and self._thread is not threading.current_thread():
                self._thread.join(timeout=2)
            while True:
                try:
                    self._events.get_nowait()
                except queue.Empty:
                    break
            self._events.put_nowait(("stop", None, None))
            if self._callback_thread and self._callback_thread is not threading.current_thread():
                self._callback_thread.join(timeout=1)
