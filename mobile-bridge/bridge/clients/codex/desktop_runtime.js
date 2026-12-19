/* Gaoge snapshot adapter v1. Discovery supplies the reviewed build data.
 *
 * This is NOT the removed Codex IPC stream v13 protocol. The transport installs
 * a CDP binding before calling installGaogeMobileDesktop({bindingName,generation}).
 * It must independently verify the loopback endpoint belongs to the installed
 * desktop process and select its default/main execution context.
 *
 * status() -> {ready,version,appVersion,generation,hostId,ownerId}
 * follow(id) -> {ownerId,conversationId,revision,pending}; unfollow(id); close()
 * Cold follows retain subscriptions with pending:true,revision:0 until the
 * desktop opens the conversation. At most 64 conversations may be followed.
 * request(method,params) uses the legacy follower parameter names, but only
 * explicitly mapped operations below. owner discovery only reads cached state.
 * Errors have .code; desktop_outcome_unknown MUST NOT be automatically retried.
 * Call status() at least every 5 seconds; 30 seconds without a client heartbeat
 * retires the lease even when a lost CDP socket leaves its binding installed.
 * Binding events: {type:"snapshot",generation,conversationId,state,revision}
 * or {type:"disconnect",generation,code}. All subscriptions die with this lease.
 */
(function (global) {
  "use strict";
  const BUILDS = Object.freeze(/*DESKTOP_PROFILES*/{});
  const VERSION = Object.keys(BUILDS)[0];
  const ENTRY = BUILDS[VERSION]?.entry;
  const MAX_BYTES = 16 * 1024 * 1024;
  const MAX_FOLLOWING = 64;
  const STATE_FIELDS = [
    "id", "sessionId", "title", "cwd", "latestModel", "modelProvider",
    "latestReasoningEffort", "latestThreadSettings", "currentPermissions",
    "latestCollaborationMode", "latestTokenUsageInfo", "tokenUsageFromHistory",
    "threadRuntimeStatus", "threadGoal", "completedThreadGoal", "turnsPagination",
    "resumeState", "historyMode",
  ];
  const TURN_FIELDS = [
    "turnId", "status", "turnStartedAtMs", "model", "reasoningEffort", "error", "diff",
  ];
  const PARAM_FIELDS = [
    "input", "model", "effort", "reasoningEffort", "collaborationMode",
    "clientUserMessageId", "serviceTier", "approvalPolicy", "approvalsReviewer",
    "sandboxPolicy", "permissions", "activePermissionProfile",
  ];
  const ITEM_FIELDS = [
    "id", "type", "status", "clientId", "clientUserMessageId", "client_id",
    "content", "input", "text", "phase", "path", "summary", "command",
    "aggregatedOutput", "exitCode", "changes", "result", "contentItems", "error",
    "server", "tool", "toolName", "arguments", "message", "planContent",
    "questions", "call_id", "name", "output",
  ];
  const REQUEST_FIELDS = [
    "itemId", "command", "cwd", "reason", "availableDecisions", "networkApprovalContext",
    "grantRoot", "changes", "permissions", "questions", "turnId", "planContent",
    "serverName", "message", "mode", "requestedSchema",
  ];
  const own = (value, key) => value != null
    ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const error = (code, message) => Object.assign(new Error(message), { code });
  function reviewedBuild(version) {
    const build = own(BUILDS, version);
    if (!build) throw error("desktop_runtime_incompatible", "当前桌面版本尚未适配。");
    return build;
  }
  const unavailable = () => error("desktop_conversation_unavailable",
    "此会话尚未由当前桌面窗口打开，请先在桌面打开会话后重连。");
  function idValue(value) {
    if (typeof value !== "string" || !/^[0-9a-f-]{16,64}$/i.test(value)) {
      throw error("desktop_invalid_params", "会话标识无效。");
    }
    return value;
  }
  function cloneData(value, budget = { nodes: 0 }, depth = 0) {
    if (++budget.nodes > 300000 || depth > 40) {
      throw error("desktop_snapshot_too_large", "会话状态过大，请在桌面查看完整历史。");
    }
    if (value == null || typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map(v => cloneData(v, budget, depth + 1));
    if (!record(value)) return undefined;
    const result = {};
    for (const key of Object.keys(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) continue;
      const child = own(value, key);
      if (child !== undefined && typeof child !== "function") {
        result[key] = cloneData(child, budget, depth + 1);
      }
    }
    return result;
  }
  function pick(value, fields, budget) {
    const result = {};
    for (const field of fields) {
      const child = own(value, field);
      if (child !== undefined) result[field] = cloneData(child, budget);
    }
    return result;
  }
  function normalizeSnapshot(state, id) {
    if (!record(state) || own(state, "id") !== id) throw unavailable();
    const budget = { nodes: 0 };
    const result = pick(state, STATE_FIELDS, budget);
    const history = own(state, "turnHistory");
    if (!record(history) || !record(own(history, "entitiesByKey"))
        || !Array.isArray(own(history, "islands"))) {
      throw error("desktop_snapshot_incompatible", "桌面会话历史格式不兼容，请更新手机连接组件。");
    }
    const entities = {};
    const source = own(history, "entitiesByKey");
    for (const key of Object.keys(source)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) continue;
      const turn = own(source, key);
      if (!record(turn) || !Array.isArray(own(turn, "items"))) {
        throw error("desktop_snapshot_incompatible", "桌面会话消息格式不兼容。");
      }
      entities[key] = pick(turn, TURN_FIELDS, budget);
      entities[key].params = pick(own(turn, "params"), PARAM_FIELDS, budget);
      entities[key].items = own(turn, "items").map(item => pick(item, ITEM_FIELDS, budget));
    }
    result.turnHistory = { kind: "canonical", history: {
      entitiesByKey: entities, islands: cloneData(own(history, "islands"), budget),
      isComplete: own(history, "isComplete") === true,
    } };
    const requests = own(state, "requests");
    if (!Array.isArray(requests)) {
      throw error("desktop_snapshot_incompatible", "桌面会话请求格式不兼容。");
    }
    result.requests = requests.map(request => {
      const projected = pick(request, ["id", "method"], budget);
      const params = own(request, "params");
      // Never forward verification challenges or unrelated native metadata.
      if (own(params, "mode") === "openai/userVerification"
          || own(params, "openai/userVerification") !== undefined) {
        projected.params = { mode: "openai/userVerification" };
      } else {
        projected.params = pick(params, REQUEST_FIELDS, budget);
        const meta = own(params, "_meta");
        if (record(meta)) projected.params._meta = pick(meta,
          ["codex_approval_kind", "connector_id", "persist", "tool_params"], budget);
      }
      return projected;
    });
    if (JSON.stringify(result).length > MAX_BYTES) {
      throw error("desktop_snapshot_too_large", "会话状态过大，请在桌面查看完整历史。");
    }
    return result;
  }
  function release(value) {
    try {
      // Native RPC stubs have typeof "function" even when the target is an
      // object. Dispose their owned reference before considering plain callbacks.
      const result = typeof value?.[Symbol.dispose] === "function" ? value[Symbol.dispose]()
        : typeof value?.unsubscribe === "function" ? value.unsubscribe()
          : typeof value === "function" ? value() : undefined;
      Promise.resolve(result).catch(() => {});
    } catch { /* A broken native lease may already have disposed the resource. */ }
  }
  function pageIsCurrent(env) {
    try {
      const url = new URL(env.location.href);
      return url.protocol === "app:" && url.hostname === "-" && url.pathname === "/index.html"
        && !url.searchParams.has("initialRoute") && env.top === env
        && env.document.documentElement.getAttribute("data-codex-window-type") === "electron";
    } catch { return false; }
  }
  async function loadReviewedEntry(env, importEntry, version = VERSION) {
    const entry = reviewedBuild(version).entry;
    const checks = [
      [pageIsCurrent(env), "window"],
      [env.document.readyState === "complete", "document"],
      [env.document.getElementById("root")?.childElementCount > 0, "root"],
      [Array.from(env.document.scripts || []).filter(script =>
        script.src === entry && script.type === "module" && !script.async).length === 1, "entry-script"],
    ];
    const failed = checks.filter(([ready]) => !ready).map(([, name]) => name);
    if (failed.length) throw error("desktop_runtime_not_ready",
      "当前桌面窗口尚未准备好，或版本尚未适配。（" + failed.join(", ") + "）");
    // The reviewed deferred module finished before document.readyState became
    // complete. Resource timings are not evidence of readiness: the desktop
    // clears them when its timing buffer fills.
    // Import only the exact already-loaded entry. Never call require(id), a
    // factory, a chunk loader, or a guessed exported initializer.
    return importEntry(entry);
  }
  function bindNative(entry, version = VERSION) {
    const build = reviewedBuild(version);
    const [contextId, connectionId, managerId, accountId] = build.modules;
    const require = own(entry, "__webpack_require__");
    const cache = own(require, "c");
    const factories = own(require, "m");
    const exportsFor = id => {
      if (typeof own(factories, id) !== "function") return null;
      return own(own(cache, id), "exports");
    };
    // These known exports include simple generated getters in the reviewed
    // build. Reading a loaded export is intentional; invoking factories is not.
    const contextModule = exportsFor(contextId), connectionModule = exportsFor(connectionId);
    const managerModule = exportsFor(managerId), accountModule = exportsFor(accountId);
    if (build.layout && typeof require === "function" && cache && factories
        && (!contextModule || !connectionModule || !managerModule || !accountModule)) {
      // On cold startup a matching chunk may still be loading. A cache miss
      // must not cause the gateway to reject this process permanently.
      throw error("desktop_runtime_not_ready", "桌面聊天模块仍在加载，请稍后重连。");
    }
    const compact = build.layout === "compact";
    const getContext = compact ? contextModule?.l : contextModule?.lv;
    const readySignal = compact ? connectionModule?.V : connectionModule?.VN;
    const clientSignal = compact ? connectionModule?.M : connectionModule?.M4;
    const accountSignal = compact ? accountModule?.b : accountModule?.bV;
    const registrySignal = managerModule?.p;
    if (typeof require !== "function" || typeof getContext !== "function"
        || !readySignal || !clientSignal || !registrySignal || !accountSignal
        || new Set([readySignal, clientSignal, registrySignal, accountSignal]).size !== 4) {
      throw error("desktop_runtime_incompatible", "当前桌面版本尚未适配。");
    }
    const context = getContext();
    const scope = context?.scope, node = scope?.node, signal = context?.abortController?.signal;
    if (!scope || !node || !signal || signal.aborted || typeof scope.watch !== "function"
        || typeof context.getManagerForHost !== "function") {
      throw error("desktop_runtime_not_ready", "当前桌面窗口尚未准备好。");
    }
    const currentConnection = () => scope.get(readySignal, "local");
    const connection = currentConnection(), client = connection?.client;
    if (connection?.status !== "ready" || !client
        || scope.get(clientSignal, "local")?.client !== client) {
      throw error("desktop_runtime_not_ready", "桌面执行器尚未连接。");
    }
    const registry = scope.get(registrySignal);
    // Only retain the opaque native account-state identity; never inspect it.
    const account = scope.get(accountSignal, "local");
    if (!account || typeof account !== "object") {
      throw error("desktop_runtime_not_ready", "桌面账户状态尚未准备好。");
    }
    // A ready real client above excludes Dgwo's pending-stub creation branch.
    const manager = context.getManagerForHost(scope, "local");
    if (typeof manager?.dup !== "function") {
      throw error("desktop_runtime_incompatible", "桌面连接租约接口不兼容。");
    }
    // Own only a duplicate reference to the existing native RPC. Closing this
    // reference must never dispose the desktop's shared manager reference.
    const rpc = manager.dup();
    const isCurrent = () => {
      if (signal.aborted || getContext() !== context || context.scope !== scope
          || scope.node !== node) return false;
      const next = currentConnection();
      return next?.status === "ready" && next.client === client
        && scope.get(clientSignal, "local")?.client === client
        && scope.get(registrySignal) === registry
        && scope.get(accountSignal, "local") === account;
    };
    return { rpc, signal, isCurrent, dispose: () => rpc[Symbol.dispose]?.(), watch(listener) {
      return scope.watch(({ get }) => {
        get(readySignal, "local");
        get(clientSignal, "local");
        get(registrySignal);
        get(accountSignal, "local");
        listener();
      });
    } };
  }
  async function createRuntime(native, { bindingName, generation, appVersion = VERSION }, env) {
    const build = reviewedBuild(appVersion);
    if (typeof generation !== "string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(generation)
        || typeof bindingName !== "string" || !/^__gaoge[A-Za-z0-9_]+$/.test(bindingName)
        || typeof env[bindingName] !== "function") {
      throw error("desktop_invalid_binding", "桌面连接标识无效。");
    }
    const rpc = native.rpc, binding = env[bindingName], subscriptions = [], following = new Map();
    const has = name => typeof rpc[name] === "function";
    const operations = {
      startTurnWithOutcome: "send", updateThreadSettingsForNextTurn: "settings",
      interruptConversationWithOutcome: "interrupt", editLastUserTurn: "edit",
      ensureConversationHistoryLoaded: "history",
      replyWithCommandExecutionApprovalDecision: "approve",
      replyWithFileChangeApprovalDecision: "approve",
      replyWithPermissionsRequestApprovalResponse: "approve",
      replyWithUserInputResponse: "approve", replyWithMcpServerElicitationResponse: "approve",
    };
    const features = {};
    for (const [name, feature] of Object.entries(operations)) {
      features[feature] = features[feature] !== false && has(name)
        && (!build.features || build.features[feature] === true);
    }
    const capabilities = Object.freeze({ ...features, attachments: build.attachments && features.send });
    const ownerId = "gaoge-runtime:" + generation;
    const now = () => env.Date?.now() ?? Date.now();
    let heartbeat = now();
    const expired = () => now() - heartbeat > 30000;
    let alive = true, poll;
    const identity = () => {
      try { return alive && !expired() && pageIsCurrent(env)
        && env[bindingName] === binding && native.isCurrent(); }
      catch { return false; }
    };
    function emit(event) { binding(JSON.stringify({ ...event, generation })); }
    function unfollow(id) {
      const lease = following.get(id);
      if (!lease) return;
      following.delete(id);
      lease.active = false;
      env.clearTimeout(lease.timer);
      lease.subscriptions.splice(0).forEach(release);
    }
    function close(code = "desktop_disconnected", notify = false) {
      if (!alive) return;
      alive = false;
      env.clearInterval(poll);
      for (const id of following.keys()) unfollow(id);
      subscriptions.splice(0).forEach(release);
      release(native.dispose);
      if (notify) { try { emit({ type: "disconnect", code }); } catch {} }
    }
    function assertCurrent() {
      if (!identity()) {
        const code = expired() ? "desktop_lease_expired" : "desktop_identity_changed";
        close(code, true);
        throw error(code, "桌面窗口、账户或执行器已变化，或连接已过期，请重新连接。");
      }
    }
    async function read(id) {
      assertCurrent();
      const state = await rpc.getConversation(id);
      try {
        assertCurrent();
        if (!state || !(await rpc.hasLocalHistorySubscription(id))) throw unavailable();
        assertCurrent();
        return normalizeSnapshot(state, id);
      } finally {
        // Resolved native payloads own any transferred RPC references.
        state?.[Symbol.dispose]?.();
      }
    }
    function addSubscription(bucket, sub) {
      if (!sub || (typeof sub.unsubscribe !== "function" && typeof sub[Symbol.dispose] !== "function")) {
        throw error("desktop_runtime_incompatible", "桌面订阅接口不兼容。");
      }
      bucket.push(sub);
      if (typeof sub.onRpcBroken === "function") {
        sub.onRpcBroken(() => close("desktop_subscription_lost", true));
      }
    }
    async function subscribe(bucket, spec, valid = () => true) {
      assertCurrent();
      const sub = await rpc.subscribe(spec);
      if (!identity()) { release(sub); assertCurrent(); }
      if (!valid()) { release(sub); throw unavailable(); }
      addSubscription(bucket, sub);
    }
    function refresh(lease) {
      if (!lease.active) return Promise.resolve();
      if (lease.reading) return lease.reading;
      lease.dirty = false;
      lease.reading = (async () => {
        try {
          const state = await read(lease.id);
          if (!lease.active || following.get(lease.id) !== lease) return;
          assertCurrent();
          emit({ type: "snapshot", conversationId: lease.id, state, revision: ++lease.revision });
        } catch (failure) {
          // Deep-link activation can lag the mobile follow request. Keep the
          // initial subscription until the desktop loads that conversation.
          // Once a snapshot was published, lost ownership must retire the lease.
          if (failure.code === "desktop_conversation_unavailable" && lease.revision === 0) return;
          if (lease.active) close(failure.code || "desktop_snapshot_failed", true);
          throw failure;
        } finally {
          lease.reading = null;
          if (lease.active && lease.dirty) schedule(lease);
        }
      })();
      return lease.reading;
    }
    function schedule(lease) {
      if (!lease.active) return;
      lease.dirty = true;
      if (lease.initializing || lease.reading || lease.timer != null) return;
      lease.timer = env.setTimeout(() => {
        lease.timer = null;
        refresh(lease).catch(() => {});
      }, 80);
    }
    async function follow(value) {
      const id = idValue(value);
      assertCurrent();
      heartbeat = now();
      let lease = following.get(id);
      if (lease) {
        await lease.ready;
        // A repeated follow is an explicit request for a fresh snapshot. A
        // cold desktop may have loaded without publishing a dirty notification.
        // Finish any older read first so this request cannot be swallowed by it.
        if (lease.reading) await lease.reading;
        assertCurrent();
        if (!lease.active || following.get(id) !== lease) throw unavailable();
        env.clearTimeout(lease.timer);
        lease.timer = null;
        await refresh(lease);
        return followResult(lease);
      }
      if (following.size >= MAX_FOLLOWING) {
        throw error("desktop_busy", "已达到同时连接会话数量上限，请先关闭部分会话。");
      }
      lease = { id, active: true, initializing: true, revision: 0, reading: null, dirty: false,
        timer: null, subscriptions: [], ready: null };
      following.set(id, lease);
      lease.ready = (async () => {
        try {
          // Subscribe first and reread after dirty notifications during a read.
          for (const field of ["listState", "metadata", "runtimeStatus", "modelSettings",
            "collaborationMode", "tokenUsageInfo", "goalState", "historyAttached"]) {
            await subscribe(lease.subscriptions, { type: "thread",
              key: { hostId: "local", threadId: id }, field, listener: () => schedule(lease) },
            () => lease.active);
          }
          await subscribe(lease.subscriptions, { type: "conversation",
            key: { hostId: "local", threadId: id }, listener: () => schedule(lease) },
          () => lease.active);
          if (!lease.active) throw unavailable();
          lease.initializing = false;
          env.clearTimeout(lease.timer);
          lease.timer = null;
          await refresh(lease);
        } catch (failure) {
          // A cancelled initialization may finish after a replacement follow.
          if (following.get(id) === lease) unfollow(id);
          throw failure;
        }
      })();
      await lease.ready;
      return followResult(lease);
    }
    function followResult(lease) {
      assertCurrent();
      if (!lease.active || following.get(lease.id) !== lease) throw unavailable();
      return { ownerId, conversationId: lease.id, revision: lease.revision, pending: lease.revision === 0 };
    }
    const unknown = () => error("desktop_outcome_unknown",
      "桌面操作结果未知，可能已提交；请查看会话后再决定是否重发。");
    const rejected = () => error("desktop_operation_rejected", "桌面未接受此操作，请检查当前会话。");
    async function request(method, params = {}) {
      assertCurrent();
      heartbeat = now();
      if (!record(params) || (params.hostId != null && params.hostId !== "local")) {
        throw error("desktop_invalid_params", "仅支持当前电脑的本地会话。");
      }
      const id = idValue(params.conversationId);
      if (method === "thread-owner-discovery") {
        await read(id);
        return { ownerId };
      }
      if (method === "thread-follower-steer-turn") {
        throw error("desktop_operation_unsupported", "此桌面版本暂不支持手机追加指令，请在桌面操作。");
      }
      const mapped = {
        "thread-follower-start-turn": "startTurnWithOutcome",
        "thread-follower-interrupt-turn": "interruptConversationWithOutcome",
        "thread-follower-edit-last-user-turn": "editLastUserTurn",
        "thread-follower-update-thread-settings": "updateThreadSettingsForNextTurn",
        "thread-follower-load-complete-history": "ensureConversationHistoryLoaded",
        "thread-follower-command-approval-decision": "replyWithCommandExecutionApprovalDecision",
        "thread-follower-file-approval-decision": "replyWithFileChangeApprovalDecision",
        "thread-follower-permissions-request-approval-response": "replyWithPermissionsRequestApprovalResponse",
        "thread-follower-submit-user-input": "replyWithUserInputResponse",
        "thread-follower-submit-mcp-server-elicitation-response": "replyWithMcpServerElicitationResponse",
      };
      const name = own(mapped, method);
      if (!name || capabilities[operations[name]] !== true || !has(name)) {
        throw error("desktop_operation_unsupported", "此桌面操作尚未适配。");
      }
      const lease = following.get(id);
      if (!lease?.active) throw unavailable();
      const state = await read(id);
      assertCurrent();
      if (!lease.active || following.get(id) !== lease) throw unavailable();
      let args;
      if (name === "startTurnWithOutcome") {
        const start = params.turnStart;
        if (!record(start) || !record(start.request) || start.request.threadId !== id
            || !Array.isArray(start.request.input) || !start.request.clientUserMessageId
            || !record(start.context)) throw error("desktop_invalid_params", "发送参数无效。");
        if (!capabilities.attachments && (start.context.fileAttachments?.length
            || start.context.attachments?.length || start.context.commentAttachments?.length
            || start.request.input.some(item => !["text", "skill"].includes(item?.type)))) {
          throw error("desktop_operation_unsupported", "当前桌面暂不支持附件。");
        }
        args = [id, cloneData(start)];
      } else if (name === "interruptConversationWithOutcome") {
        if (params.mode !== "user-stop" || typeof params.expectedTurnId !== "string") {
          throw error("desktop_invalid_params", "停止任务参数无效。");
        }
        args = [id, params.expectedTurnId];
      } else if (name === "ensureConversationHistoryLoaded") {
        args = [id, [], { force: true }];
      } else if (name === "updateThreadSettingsForNextTurn") {
        if (!record(params.threadSettings)) throw error("desktop_invalid_params", "会话设置无效。");
        args = [id, cloneData(params.threadSettings)];
      } else if (name === "editLastUserTurn") {
        if (typeof params.turnId !== "string" || typeof params.message !== "string") {
          throw error("desktop_invalid_params", "编辑消息参数无效。");
        }
        args = [id, pick(params, ["turnId", "message", "clientUserMessageId", "serviceTier",
          "allowEarlierMessages", "shouldSendPermissionOverrides", "agentMode", "additionalContext"])];
      } else {
        const expected = {
          replyWithCommandExecutionApprovalDecision: ["item/commandExecution/requestApproval"],
          replyWithFileChangeApprovalDecision: ["item/fileChange/requestApproval"],
          replyWithPermissionsRequestApprovalResponse: ["item/permissions/requestApproval"],
          replyWithUserInputResponse: ["item/tool/requestUserInput"],
          replyWithMcpServerElicitationResponse: ["mcpServer/elicitation/request"],
        }[name];
        const pending = state.requests.find(r => r.id === params.requestId);
        if (!pending || !expected.includes(pending.method)) throw rejected();
        if (pending.params.mode === "openai/userVerification") {
          throw error("desktop_operation_unsupported", "身份验证请求请在桌面处理。");
        }
        const decision = name.endsWith("Decision");
        if (decision ? !["accept", "decline", "cancel"].includes(params.decision)
          : !record(params.response)) throw error("desktop_invalid_params", "审批响应无效。");
        if (decision && pending.params.availableDecisions?.length
            && !pending.params.availableDecisions.includes(params.decision)) throw rejected();
        args = [id, params.requestId, cloneData(decision ? params.decision : params.response)];
      }
      let outcome;
      try {
        assertCurrent();
        outcome = await rpc[name](...args);
        assertCurrent();
      } catch (failure) {
        if (name === "ensureConversationHistoryLoaded") throw failure;
        throw unknown();
      }
      try {
        if (name === "startTurnWithOutcome" || name === "interruptConversationWithOutcome") {
          const status = typeof outcome === "string" ? outcome : outcome?.status;
          if (status === "rejected") throw rejected();
          if (status !== "accepted") throw unknown();
        } else if (name === "updateThreadSettingsForNextTurn") {
          if (outcome === false) throw rejected();
          if (outcome !== true) throw unknown();
        }
      } finally { outcome?.[Symbol.dispose]?.(); }
      schedule(lease);
      return name === "ensureConversationHistoryLoaded" ? { loaded: true }
        : name === "updateThreadSettingsForNextTurn" ? { applied: true }
          : { status: "accepted" };
    }
    try {
      assertCurrent();
      if (!["getHostId", "getConversation", "hasLocalHistorySubscription", "subscribe"].every(has)) {
        throw error("desktop_runtime_incompatible", "当前桌面缺少实时会话读取接口。");
      }
      if (await rpc.getHostId() !== "local") throw error("desktop_identity_changed", "桌面执行器不是本地会话。");
      assertCurrent();
      // A read-only lease hides the explicit text queue. Decline it during
      // setup, before subscribing or sending, so discovery can recheck the GUI.
      if (build.layout && !capabilities.send) {
        throw error("desktop_runtime_incompatible", "无法确认当前桌面的消息发送接口。");
      }
      const invalidated = () => close("desktop_identity_changed", true);
      native.signal.addEventListener("abort", invalidated, { once: true });
      subscriptions.push(() => native.signal.removeEventListener("abort", invalidated));
      subscriptions.push(native.watch(() => { if (!identity()) invalidated(); }));
      if (typeof rpc.onRpcBroken === "function") rpc.onRpcBroken(invalidated);
      await subscribe(subscriptions, { type: "notification", key: { hostId: "local" },
        methods: ["account/updated", "account/login/completed"], listener: invalidated });
      await subscribe(subscriptions, { type: "event", key: { hostId: "local" },
        event: "auth-status", listener: invalidated });
      poll = env.setInterval(() => {
        if (!identity()) close(expired() ? "desktop_lease_expired" : "desktop_identity_changed", true);
      }, 500);
      assertCurrent();
    } catch (failure) { close(); throw failure; }
    return Object.freeze({
      status() {
        if (!identity()) close(expired() ? "desktop_lease_expired" : "desktop_identity_changed", true);
        if (alive) heartbeat = now();
        return { ready: alive, version: 1, appVersion, generation, hostId: "local", ownerId, capabilities };
      },
      follow, unfollow, request, close: () => close(),
    });
  }
  async function installGaogeMobileDesktop(options) {
    const token = {};
    global.__gaogeMobileDesktopInstallToken = token;
    global.__gaogeMobileDesktopV1?.close?.();
    const version = options.appVersion;
    reviewedBuild(version);
    const entry = await loadReviewedEntry(global, url => import(url), version);
    if (global.__gaogeMobileDesktopInstallToken !== token) {
      throw error("desktop_identity_changed", "桌面连接安装已被替换。");
    }
    const runtime = await createRuntime(bindNative(entry, version), options, global);
    if (global.__gaogeMobileDesktopInstallToken !== token) {
      runtime.close();
      throw error("desktop_identity_changed", "桌面连接安装已被替换。");
    }
    global.__gaogeMobileDesktopV1 = runtime;
    return runtime.status();
  }
  global.installGaogeMobileDesktop = installGaogeMobileDesktop;
  if (typeof module === "object" && module.exports) {
    module.exports = { bindNative, createRuntime, loadReviewedEntry, normalizeSnapshot, ENTRY, BUILDS };
  }
})(globalThis);
