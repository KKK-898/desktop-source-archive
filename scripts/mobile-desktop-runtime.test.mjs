import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import test from "node:test";

const testModule = { exports: {} };
const profiles = readFileSync(new URL("../mobile-bridge/bridge/desktop_profiles.json", import.meta.url), "utf8");
const source = readFileSync(new URL(
  "../mobile-bridge/bridge/clients/codex/desktop_runtime.js", import.meta.url), "utf8")
  .replace("/*DESKTOP_PROFILES*/{}", profiles);
runInThisContext(`(function(module) { ${source}\n })`, { filename: "desktop_runtime.js" })(testModule);
const { bindNative, createRuntime, loadReviewedEntry, normalizeSnapshot, ENTRY, BUILDS } = testModule.exports;
const ID = "01234567-89ab-cdef-0123-456789abcdef";
const NEXT = "12345678-89ab-cdef-0123-456789abcdef";
const options = { bindingName: "__gaogeTestBinding", generation: "test-generation-1" };
const flush = async () => { for (let n = 0; n < 24; ++n) await Promise.resolve(); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function snapshot() {
  return {
    id: ID, sessionId: ID, title: "Native conversation", cwd: "D:\\project",
    latestModel: "model-a", modelProvider: "provider-a", threadRuntimeStatus: { type: "idle" },
    privateNativeData: "must not leave renderer",
    requests: [],
    turnHistory: {
      isComplete: true, generation: 7,
      entitiesByKey: { turn1: {
        turnId: "turn1", status: "completed", privateData: "omit",
        params: { input: [{ type: "text", text: "hello" }], clientUserMessageId: "submission1",
          config: { apiKey: "omit" } },
        items: [{ id: "answer1", type: "agentMessage", text: "native answer",
          nativeInternal: "omit" }],
      } },
      islands: [{ entries: [{ value: "turn1" }] }],
    },
  };
}
function fixture() {
  const timers = new Map(), intervals = new Map(), events = [], specs = [], calls = [];
  let timerId = 0, current = true, closed = 0, state = snapshot(), reads = 0, time = 100000;
  const abort = new AbortController();
  const env = {
    location: { href: "app://-/index.html" },
    document: {
      readyState: "complete",
      documentElement: { getAttribute: () => "electron" },
      getElementById: () => ({ childElementCount: 1 }),
      scripts: [{ src: ENTRY, type: "module", async: false }],
    },
    performance: { getEntriesByType: () => [{ name: ENTRY }] },
    Date: { now: () => time },
    [options.bindingName]: text => events.push(JSON.parse(text)),
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: id => timers.delete(id),
    setInterval: fn => { intervals.set(++timerId, fn); return timerId; },
    clearInterval: id => intervals.delete(id),
  };
  env.top = env;
  const rpc = {
    getHostId: async () => "local",
    getConversation: async () => { ++reads; return state; },
    hasLocalHistorySubscription: async () => true,
    onRpcBroken(fn) { this.broken = fn; },
    subscribe: async spec => {
      const sub = { spec, released: false, onRpcBroken(fn) { this.broken = fn; },
        unsubscribe() { this.released = true; } };
      specs.push(sub);
      return sub;
    },
  };
  for (const name of ["startTurnWithOutcome", "interruptConversationWithOutcome",
    "editLastUserTurn", "updateThreadSettingsForNextTurn", "ensureConversationHistoryLoaded",
    "replyWithCommandExecutionApprovalDecision", "replyWithFileChangeApprovalDecision",
    "replyWithPermissionsRequestApprovalResponse", "replyWithUserInputResponse",
    "replyWithMcpServerElicitationResponse"]) {
    rpc[name] = async (...args) => { calls.push({ name, args });
      return name === "startTurnWithOutcome" ? "accepted"
        : name === "interruptConversationWithOutcome" ? { status: "accepted" }
          : name === "updateThreadSettingsForNextTurn" ? true : undefined; };
  }
  let watched;
  const native = { rpc, signal: abort.signal, isCurrent: () => current,
    dispose: () => { ++closed; }, watch: fn => { watched = fn; return () => { watched = null; }; } };
  return {
    env, native, rpc, events, specs, calls, timers, intervals, abort,
    install: () => createRuntime(native, options, env),
    state: value => { state = value; },
    invalidate: () => { current = false; watched?.(); },
    advance: milliseconds => { time += milliseconds; },
    get reads() { return reads; },
    get closed() { return closed; },
    tick: async () => {
      const batch = [...timers.values()];
      timers.clear();
      batch.forEach(fn => fn());
      await flush();
    },
    dirty: () => specs.find(sub => sub.spec.type === "conversation" && !sub.released)?.spec.listener(),
  };
}
const startParams = () => ({ conversationId: ID, hostId: "local", turnStart: {
  request: { threadId: ID, input: [{ type: "text", text: "hello" }],
    clientUserMessageId: "mobile-message-1" },
  context: { inheritThreadSettings: true, attachments: [], commentAttachments: [] },
} });
test("settings acknowledge the native boolean result expected by model and permission updates", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  for (const threadSettings of [
    { model: "model-b", effort: "high" },
    { permissions: ":workspace", approvalPolicy: "on-request" },
  ]) {
    assert.deepEqual(await runtime.request("thread-follower-update-thread-settings",
      { conversationId: ID, threadSettings }), { applied: true });
    assert.deepEqual(f.calls.at(-1), {
      name: "updateThreadSettingsForNextTurn", args: [ID, threadSettings],
    });
  }
  f.rpc.updateThreadSettingsForNextTurn = async () => false;
  await assert.rejects(runtime.request("thread-follower-update-thread-settings",
    { conversationId: ID, threadSettings: { model: "model-c", effort: "low" } }),
  { code: "desktop_operation_rejected" });
  for (const outcome of [undefined, null, {}, { status: "accepted" }]) {
    f.rpc.updateThreadSettingsForNextTurn = async () => outcome;
    await assert.rejects(runtime.request("thread-follower-update-thread-settings",
      { conversationId: ID, threadSettings: { model: "model-c", effort: "low" } }),
    { code: "desktop_outcome_unknown" });
  }
  runtime.close();
});
test("only the reviewed loaded Electron main document can import its entry", async () => {
  const f = fixture(), imports = [];
  assert.equal(await loadReviewedEntry(f.env, async url => { imports.push(url); return 7; }), 7);
  assert.deepEqual(imports, [ENTRY]);
  for (const href of ["https://example.com/", "app://-/index.html?initialRoute=%2Favatar-overlay"]) {
    f.env.location.href = href;
    await assert.rejects(loadReviewedEntry(f.env, () => assert.fail("must not import")), {
      code: "desktop_runtime_not_ready",
    });
  }
  f.env.location.href = "app://-/index.html";
  f.env.performance.getEntriesByType = () => [];
  assert.equal(await loadReviewedEntry(f.env, async () => 8), 8,
    "the desktop may clear resource timing history after loading");
  f.env.document.scripts[0].async = true;
  await assert.rejects(loadReviewedEntry(f.env, () => assert.fail("must not import")));
  f.env.document.scripts[0].async = false;
  f.env.document.scripts[0].type = "";
  await assert.rejects(loadReviewedEntry(f.env, () => assert.fail("must not import")));
});
test("each reviewed version requires its own loaded entry and reports its actual version", async () => {
  for (const [version, build] of Object.entries(BUILDS)) {
    const f = fixture(), imports = [];
    f.env.document.scripts[0].src = build.entry;
    await loadReviewedEntry(f.env, async url => { imports.push(url); return {}; }, version);
    assert.deepEqual(imports, [build.entry]);
    const runtime = await createRuntime(f.native, { ...options, appVersion: version }, f.env);
    assert.equal(runtime.status().appVersion, version);
    runtime.close();
    f.env.document.scripts[0].src = "app://-/assets/unknown-build.js";
    await assert.rejects(loadReviewedEntry(f.env, () => assert.fail("must not import"), version),
      { code: "desktop_runtime_not_ready" });
  }
  const f = fixture();
  await assert.rejects(loadReviewedEntry(f.env, () => assert.fail("must not import"), "99.9999.99999"),
    { code: "desktop_runtime_incompatible" });
  assert.throws(() => bindNative({}, "99.9999.99999"), { code: "desktop_runtime_incompatible" });
  await assert.rejects(createRuntime(f.native, { ...options, appVersion: "99.9999.99999" }, f.env),
    { code: "desktop_runtime_incompatible" });
});
test("optional RPC changes retain independent live controls but read methods are mandatory", async () => {
  const f = fixture();
  delete f.rpc.updateThreadSettingsForNextTurn;
  delete f.rpc.interruptConversationWithOutcome;
  const runtime = await f.install();
  assert.deepEqual(runtime.status().capabilities, {
    send: true, settings: false, attachments: true, interrupt: false, history: true, edit: true, approve: true,
  });
  runtime.close();
  delete f.rpc.getConversation;
  await assert.rejects(f.install(), { code: "desktop_runtime_incompatible" });
});
function automaticAdapter(features = {}) {
  const local = { exports: {} };
  const build = { entry: ENTRY, modules: ["Ax10", "By20", "Cz30", "Dt40"], layout: "compact",
    attachments: false, features: { send: true, settings: false, interrupt: true, edit: true,
      history: true, approve: false, ...features } };
  const script = source.replace(profiles, JSON.stringify({ "99.12.42": build }));
  runInThisContext("(function(module) {" + script + "\n})")(local);
  return local.exports;
}
test("automatic matches without a verified sender cannot publish a connected read-only lease", async () => {
  for (const send of [true, false]) {
    const f = fixture(), adapter = automaticAdapter({ send, settings: true });
    if (send) delete f.rpc.startTurnWithOutcome;
    await assert.rejects(adapter.createRuntime(f.native, options, f.env), { code: "desktop_runtime_incompatible" });
    assert.equal(f.calls.length, 0);
    assert.equal(f.specs.length, 0);
    assert.equal(f.closed, 1);
    assert.equal(f.intervals.size, 0);
  }
  const f = fixture(), adapter = automaticAdapter({ send: false });
  f.rpc.getHostId = async () => "remote";
  await assert.rejects(adapter.createRuntime(f.native, options, f.env), { code: "desktop_identity_changed" });
  assert.equal(f.closed, 1);
});
test("an automatic match gates callable proxy methods and attachments before sending", async () => {
  const f = fixture(), adapter = automaticAdapter();
  const runtime = await adapter.createRuntime(f.native, options, f.env);
  await runtime.follow(ID);
  assert.deepEqual(runtime.status().capabilities, {
    send: true, settings: false, attachments: false, interrupt: true, history: true, edit: true, approve: false,
  });
  const unsupported = { code: "desktop_operation_unsupported" };
  for (const method of ["thread-follower-update-thread-settings", "thread-follower-command-approval-decision"]) {
    await assert.rejects(runtime.request(method, { conversationId: ID }), unsupported);
  }
  const image = startParams(), file = startParams();
  image.turnStart.request.input.push({ type: "localImage", path: "image.png" });
  file.turnStart.context.fileAttachments = [{ name: "file.txt" }];
  for (const params of [image, file]) {
    await assert.rejects(runtime.request("thread-follower-start-turn", params), unsupported);
  }
  assert.equal(f.calls.length, 0);
  await runtime.request("thread-follower-start-turn", startParams());
  assert.equal(f.calls.length, 1);
  runtime.close();
  f.rpc.getHostId = async () => "remote";
  await assert.rejects(adapter.createRuntime(f.native, options, f.env), { code: "desktop_identity_changed" });
});
test("native discovery reads loaded exports and never invokes module factories or pending manager", () => {
  const raw = {}, ready = {}, registrySignal = {}, accountSignal = {};
  const account = {}, client = {}, registry = {};
  const abort = new AbortController();
  let connected = true, managers = 0, duplicateDisposed = 0;
  const manager = { dup: () => ({ [Symbol.dispose]: () => ++duplicateDisposed }) };
  const scope = { node: {}, watch() {}, get(signal) {
    if (signal === raw) return { client: connected ? client : null };
    if (signal === ready) return { status: connected ? "ready" : "loading", client };
    if (signal === registrySignal) return registry;
    if (signal === accountSignal) return account;
  } };
  const context = { scope, abortController: abort,
    getManagerForHost: () => { ++managers; return manager; } };
  const modules = {
    bB0J: { lv: () => context }, l00C: { M4: raw, VN: ready },
    Dgwo: { p: registrySignal }, w0gB: { bV: accountSignal },
  };
  function webpack() { assert.fail("module require is forbidden"); }
  webpack.c = Object.fromEntries(Object.entries(modules).map(([id, exports]) => [id, { exports }]));
  webpack.m = Object.fromEntries(Object.keys(modules).map(id => [id, () => assert.fail("factory")]));
  const native = bindNative({ __webpack_require__: webpack });
  assert.equal(managers, 1);
  assert.equal(native.isCurrent(), true);
  native.dispose();
  assert.equal(duplicateDisposed, 1);
  connected = false;
  assert.equal(native.isCurrent(), false);
  assert.throws(() => bindNative({ __webpack_require__: webpack }), { code: "desktop_runtime_not_ready" });
  assert.equal(managers, 1);
  connected = true;
  const adapter = automaticAdapter();
  assert.throws(() => adapter.bindNative({ __webpack_require__: webpack }), { code: "desktop_runtime_not_ready" });
  const compact = {
    Ax10: { l: () => context }, By20: { M: raw, V: ready }, Cz30: { p: registrySignal }, Dt40: { b: accountSignal },
  };
  webpack.c = Object.fromEntries(Object.entries(compact).map(([id, exports]) => [id, { exports }]));
  webpack.m = Object.fromEntries(Object.keys(compact).map(id => [id, () => assert.fail("factory")]));
  const matched = adapter.bindNative({ __webpack_require__: webpack });
  assert.equal(matched.isCurrent(), true);
  matched.dispose();
  compact.By20.V = raw;
  assert.throws(() => adapter.bindNative({ __webpack_require__: webpack }), { code: "desktop_runtime_incompatible" });
  assert.equal(managers, 2);
});
test("snapshot normalization preserves ordered conversation data and excludes native internals", () => {
  const value = snapshot();
  value.requests = [{ id: 4, method: "mcpServer/elicitation/request",
    params: { mode: "openai/userVerification", challenge: "secret", requestedSchema: {} } }];
  Object.defineProperty(value, "latestReasoningEffort", { enumerable: true,
    get() { assert.fail("snapshot getters must not run"); } });
  const result = normalizeSnapshot(value, ID);
  assert.equal(result.turnHistory.kind, "canonical");
  assert.equal(result.turnHistory.history.entitiesByKey.turn1.items[0].text, "native answer");
  assert.equal(result.privateNativeData, undefined);
  assert.equal(result.turnHistory.history.entitiesByKey.turn1.privateData, undefined);
  assert.equal(result.turnHistory.history.entitiesByKey.turn1.params.config, undefined);
  assert.deepEqual(result.requests[0].params, { mode: "openai/userVerification" });
  assert.throws(() => normalizeSnapshot(value, NEXT), { code: "desktop_conversation_unavailable" });
});
test("follow subscribes before snapshot, coalesces bursts, and increments adapter revisions", async () => {
  const f = fixture(), runtime = await f.install();
  const first = await runtime.follow(ID);
  assert.equal(first.revision, 1);
  assert.equal(f.events[0].type, "snapshot");
  assert.equal(f.events[0].generation, options.generation);
  assert.equal(f.events[0].state.modelProvider, "provider-a");
  assert.ok(f.specs.some(sub => sub.spec.field === "listState"));
  for (let n = 0; n < 100; ++n) f.dirty();
  assert.equal(f.timers.size, 1);
  await f.tick();
  assert.equal(f.reads, 2);
  assert.equal(f.events[1].revision, 2);
  runtime.unfollow(ID);
  f.dirty();
  assert.equal(f.timers.size, 0);
  runtime.close();
  assert.ok(f.specs.every(sub => sub.released));
  assert.equal(f.closed, 1);
  assert.equal(f.intervals.size, 0);
});
test("repeated follow recovers a cold conversation without a native dirty notification", async () => {
  const f = fixture(), runtime = await f.install();
  f.state(null);
  assert.equal((await runtime.follow(ID)).pending, true);
  const subscriptions = f.specs.length;
  f.state(snapshot());
  const result = await runtime.follow(ID);
  assert.equal(result.pending, false);
  assert.equal(result.revision, 1);
  assert.equal(f.reads, 2);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].state.id, ID);
  assert.equal(f.specs.length, subscriptions);
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls.length, 0);
  runtime.close();
});
test("repeated follow republishes a fresh snapshot without duplicating subscriptions", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  const subscriptions = f.specs.length;
  f.state({ ...snapshot(), title: "changed without notification" });
  const result = await runtime.follow(ID);
  assert.equal(result.revision, 2);
  assert.equal(f.reads, 2);
  assert.equal(f.events[1].state.title, "changed without notification");
  assert.equal(f.specs.length, subscriptions);
  assert.equal(f.timers.size, 0);
  runtime.close();
});
test("follow during a snapshot read waits for a subsequent fresh read", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  const older = deferred(), newer = deferred();
  let reads = 0, finished = false;
  f.rpc.getConversation = () => ++reads === 1 ? older.promise : newer.promise;
  f.dirty();
  await f.tick();
  const follow = runtime.follow(ID).then(result => { finished = true; return result; });
  await flush();
  assert.equal(reads, 1);
  assert.equal(finished, false);
  // An intervening dirty notification must not add a redundant timer/read.
  f.dirty();
  older.resolve({ ...snapshot(), title: "older in-flight state" });
  await flush();
  assert.equal(reads, 2);
  assert.equal(finished, false);
  assert.equal(f.timers.size, 0);
  newer.resolve({ ...snapshot(), title: "fresh follow state" });
  assert.equal((await follow).revision, 3);
  assert.equal(f.events[1].state.title, "older in-flight state");
  assert.equal(f.events[2].state.title, "fresh follow state");
  assert.equal(f.timers.size, 0);
  runtime.close();
});
test("unfollow or close during a repeated follow releases resources and discards the read", async () => {
  for (const action of ["unfollow", "close"]) {
    const f = fixture(), runtime = await f.install();
    await runtime.follow(ID);
    const pending = deferred();
    let reads = 0, disposed = 0;
    f.rpc.getConversation = () => { ++reads; return pending.promise; };
    f.dirty();
    await f.tick();
    const follow = runtime.follow(ID);
    await flush();
    f.dirty();
    if (action === "unfollow") runtime.unfollow(ID);
    else runtime.close();
    const rejected = assert.rejects(follow, {
      code: action === "unfollow" ? "desktop_conversation_unavailable" : "desktop_identity_changed",
    });
    pending.resolve({ ...snapshot(), [Symbol.dispose]() { ++disposed; } });
    await rejected;
    await flush();
    assert.equal(reads, 1);
    assert.equal(disposed, 1);
    assert.equal(f.events.filter(event => event.type === "snapshot").length, 1);
    assert.equal(f.timers.size, 0);
    assert.ok(f.specs.filter(sub => sub.spec.key.threadId === ID).every(sub => sub.released));
    runtime.close();
    assert.ok(f.specs.every(sub => sub.released));
    assert.equal(f.intervals.size, 0);
    assert.equal(f.closed, 1);
  }
});
test("a notification arriving during a read schedules a fresh complete snapshot", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  const pending = deferred();
  f.rpc.getConversation = () => pending.promise;
  f.dirty();
  await f.tick();
  f.dirty();
  pending.resolve(snapshot());
  await flush();
  assert.equal(f.events.length, 2);
  assert.equal(f.timers.size, 1);
  f.rpc.getConversation = async () => ({ ...snapshot(), title: "newest" });
  await f.tick();
  assert.equal(f.events.at(-1).state.title, "newest");
  runtime.close();
});
test("account or context replacement discards in-flight snapshots and disables writes", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  const pending = deferred();
  f.rpc.getConversation = () => pending.promise;
  f.dirty();
  await f.tick();
  f.invalidate();
  pending.resolve(snapshot());
  await flush();
  assert.equal(runtime.status().ready, false);
  assert.equal(f.events.filter(e => e.type === "snapshot").length, 1);
  assert.equal(f.events.at(-1).type, "disconnect");
  assert.ok(f.specs.every(sub => sub.released));
  await assert.rejects(runtime.request("thread-follower-start-turn", startParams()), {
    code: "desktop_identity_changed",
  });
  assert.equal(f.calls.length, 0);
});
test("account notifications and native subscription loss immediately invalidate the lease", async () => {
  for (const event of ["account", "broken", "abort"]) {
    const f = fixture(), runtime = await f.install();
    await runtime.follow(ID);
    if (event === "account") f.specs.find(s => s.spec.type === "notification").spec.listener();
    if (event === "broken") f.specs.find(s => s.spec.type === "conversation").broken();
    if (event === "abort") f.abort.abort();
    assert.equal(runtime.status().ready, false);
    assert.ok(f.specs.every(sub => sub.released));
  }
});
test("unfollow during subscription setup releases the late native subscription", async () => {
  const f = fixture(), runtime = await f.install();
  const pending = deferred();
  f.rpc.subscribe = () => pending.promise;
  const follow = runtime.follow(ID);
  runtime.unfollow(ID);
  const late = { released: false, unsubscribe() { this.released = true; } };
  pending.resolve(late);
  await assert.rejects(follow, { code: "desktop_conversation_unavailable" });
  assert.equal(late.released, true);
  assert.equal(f.events.length, 0);
  runtime.close();
});
test("a cancelled follow finishing late cannot release its replacement lease", async () => {
  const f = fixture(), runtime = await f.install();
  const pending = deferred(), subscribe = f.rpc.subscribe;
  f.rpc.subscribe = () => pending.promise;
  const cancelled = runtime.follow(ID);
  runtime.unfollow(ID);
  f.rpc.subscribe = subscribe;
  assert.equal((await runtime.follow(ID)).revision, 1);
  const subscriptions = f.specs.length;
  const late = { released: false, unsubscribe() { this.released = true; } };
  const rejected = assert.rejects(cancelled, { code: "desktop_conversation_unavailable" });
  pending.resolve(late);
  await rejected;
  assert.equal(late.released, true);
  assert.ok(f.specs.filter(sub => sub.spec.key.threadId === ID).every(sub => !sub.released));
  assert.equal((await runtime.follow(ID)).revision, 2);
  assert.equal(f.specs.length, subscriptions);
  runtime.close();
  assert.ok(f.specs.every(sub => sub.released));
});
test("owner discovery does not resume cold conversations or create an executor", async () => {
  const f = fixture(), runtime = await f.install();
  assert.deepEqual(await runtime.request("thread-owner-discovery", { conversationId: ID }), {
    ownerId: "gaoge-runtime:" + options.generation,
  });
  f.state(null);
  await assert.rejects(runtime.request("thread-owner-discovery", { conversationId: ID }), {
    code: "desktop_conversation_unavailable",
  });
  assert.equal(f.calls.length, 0);
  assert.equal(runtime.status().ready, true);
  runtime.close();
});
test("only accepted start results succeed, preserving native message id without retry", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  assert.deepEqual(await runtime.request("thread-follower-start-turn", startParams()), {
    status: "accepted",
  });
  assert.equal(f.calls[0].args[0], ID);
  assert.equal(f.calls[0].args[1].request.clientUserMessageId, "mobile-message-1");
  assert.equal(Object.getPrototypeOf(f.calls[0].args[1]), Object.prototype);
  let calls = 0;
  for (const [outcome, code] of [["rejected", "desktop_operation_rejected"],
    ["unconfirmed", "desktop_outcome_unknown"], [undefined, "desktop_outcome_unknown"]]) {
    f.rpc.startTurnWithOutcome = async () => { ++calls; return outcome; };
    await assert.rejects(runtime.request("thread-follower-start-turn", startParams()), { code });
  }
  assert.equal(calls, 3);
  f.rpc.startTurnWithOutcome = async () => { ++calls; throw new Error("transport lost"); };
  await assert.rejects(runtime.request("thread-follower-start-turn", startParams()), {
    code: "desktop_outcome_unknown",
  });
  assert.equal(calls, 4);
  runtime.close();
});
test("unsupported operations, wrong hosts and cross-conversation starts never invoke native methods", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  for (const method of ["thread-follower-steer-turn", "account/logout", "thread/start"]) {
    await assert.rejects(runtime.request(method, { conversationId: ID }), {
      code: "desktop_operation_unsupported",
    });
  }
  const wrong = startParams();
  wrong.turnStart.request.threadId = NEXT;
  await assert.rejects(runtime.request("thread-follower-start-turn", wrong), {
    code: "desktop_invalid_params",
  });
  await assert.rejects(runtime.request("thread-follower-start-turn", { ...startParams(), hostId: "ssh" }), {
    code: "desktop_invalid_params",
  });
  assert.equal(f.calls.length, 0);
  runtime.close();
});
test("approvals require a current native request of the matching type", async () => {
  const f = fixture(), runtime = await f.install();
  const state = snapshot();
  state.requests = [{ id: 23, method: "item/commandExecution/requestApproval",
    params: { command: "test", availableDecisions: ["accept", "decline"] } }];
  f.state(state);
  await runtime.follow(ID);
  await assert.rejects(runtime.request("thread-follower-file-approval-decision", {
    conversationId: ID, requestId: 23, decision: "accept",
  }), { code: "desktop_operation_rejected" });
  await assert.rejects(runtime.request("thread-follower-command-approval-decision", {
    conversationId: ID, requestId: 23, decision: "cancel",
  }), { code: "desktop_operation_rejected" });
  await runtime.request("thread-follower-command-approval-decision", {
    conversationId: ID, requestId: 23, decision: "accept",
  });
  assert.deepEqual(f.calls[0], {
    name: "replyWithCommandExecutionApprovalDecision", args: [ID, 23, "accept"],
  });
  runtime.close();
});
test("lost native history ownership disconnects and cannot write from the old snapshot", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  f.rpc.hasLocalHistorySubscription = async () => false;
  f.dirty();
  await f.tick();
  assert.equal(runtime.status().ready, false);
  await assert.rejects(runtime.request("thread-follower-start-turn", startParams()));
  assert.equal(f.calls.length, 0);
});
test("client heartbeat expiry cleans subscriptions even if the CDP binding still exists", async () => {
  const f = fixture(), runtime = await f.install();
  await runtime.follow(ID);
  f.advance(25000);
  assert.equal(runtime.status().ready, true);
  f.advance(25000);
  assert.equal(runtime.status().ready, true);
  f.advance(31000);
  [...f.intervals.values()].forEach(fn => fn());
  assert.equal(runtime.status().ready, false);
  assert.equal(f.events.at(-1).code, "desktop_lease_expired");
  assert.ok(f.specs.every(sub => sub.released));
  assert.equal(typeof f.env[options.bindingName], "function");
});
test("native callable RPC subscription objects are disposed, never invoked as callbacks", async () => {
  const f = fixture();
  let released = 0;
  f.rpc.subscribe = async () => {
    const stub = () => assert.fail("RPC object is not a function target");
    stub[Symbol.dispose] = () => { ++released; };
    stub.onRpcBroken = () => {};
    return stub;
  };
  const runtime = await f.install();
  await runtime.follow(ID);
  runtime.close();
  assert.equal(released, 11);
});
test("a cold follow waits for native activation without disconnecting or starting an executor", async () => {
  const f = fixture(), runtime = await f.install();
  f.state(null);
  const pending = await runtime.follow(ID);
  assert.equal(pending.revision, 0);
  assert.equal(pending.pending, true);
  assert.equal(runtime.status().ready, true);
  assert.equal(f.events.length, 0);
  assert.ok(f.specs.some(sub => sub.spec.type === "conversation" && !sub.released));
  await assert.rejects(runtime.request("thread-follower-start-turn", startParams()), {
    code: "desktop_conversation_unavailable",
  });
  assert.equal(f.calls.length, 0);
  f.state(snapshot());
  f.dirty();
  await f.tick();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].type, "snapshot");
  assert.equal(f.events[0].revision, 1);
  assert.equal((await runtime.follow(ID)).pending, false);
  f.state(null);
  f.dirty();
  await f.tick();
  assert.equal(runtime.status().ready, false);
  assert.equal(f.events.at(-1).type, "disconnect");
});
test("follows are bounded and an unfollow frees capacity", async () => {
  const f = fixture(), runtime = await f.install();
  f.state(null);
  const ids = Array.from({ length: 65 }, (_, n) =>
    n.toString(16).padStart(8, "0") + "-89ab-cdef-0123-456789abcdef");
  for (const id of ids.slice(0, 64)) {
    assert.equal((await runtime.follow(id)).pending, true);
  }
  const before = f.specs.length;
  await assert.rejects(runtime.follow(ids[64]), { code: "desktop_busy" });
  assert.equal(f.specs.length, before);
  assert.equal(runtime.status().ready, true);
  runtime.unfollow(ids[0]);
  assert.equal((await runtime.follow(ids[64])).pending, true);
  runtime.close();
  assert.ok(f.specs.every(sub => sub.released));
});
