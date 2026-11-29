import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const app = readFileSync(new URL('../mobile-bridge/web/shell/app.js', import.meta.url), 'utf8')
const timelineSource = readFileSync(new URL('../mobile-bridge/web/features/chat/timeline.js', import.meta.url), 'utf8')
function section(start, end) {
  const from = app.indexOf(start), to = app.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `Missing source section: ${start}`)
  return app.slice(from, to)
}
const apiSource = section('async function api(', '\nconst workbench=')
const accessSource = section('function sessionAccess(', '\nfunction sourceLabel(')
const renderSource = section('function renderState(', "\n$('send-mode').onchange=")
const reconnectSource = section('async function reconnectChat(', "\n$('reconnect').onclick=")
const createSource = section("$('new-chat-form').onsubmit=async", '\nconst messageActions=')
const noop = () => {}
const controlChannelError = '未找到 Codex 桌面控制通道。请确认 Codex 已运行；如果已经运行，当前桌面版本可能未提供此连接通道，请更新兼容的手机连接组件后重试。'
const controlAccessError = '无法访问 Codex 桌面连接通道，请检查是否与 Codex 使用同一系统用户和权限级别后重试。'
const connectedView = () => ({
  connected: true, activating: false, connecting: false, loadingHistory: false,
  access: { source: 'desktop', canSend: true, canReconnect: true },
  requests: [], submissions: [], status: 'idle', title: '新聊天', host: 'local', files: [],
})
function timers() {
  let next = 0
  const pending = new Map()
  return {
    pending,
    setTimeout(fn, ms) { pending.set(++next, { fn, ms }); return next },
    clearTimeout(id) { pending.delete(id) },
    fire(ms) {
      const entry = [...pending].find(([, timer]) => timer.ms === ms)
      assert.ok(entry, `Expected a ${ms} ms deadline`)
      pending.delete(entry[0]); entry[1].fn()
    },
  }
}
function blocked(signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new DOMException('The operation was aborted', 'AbortError'))
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
}
function apiContext(fetch) {
  const clock = timers()
  const context = vm.createContext({
    ...clock, fetch, AbortController, csrf: 'csrf', hostUrl: value => value,
    t: value => value, authLost: noop,
  })
  vm.runInContext(apiSource, context)
  return { context, clock }
}
function uiContext() {
  const nodes = new Map()
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: 'send', hidden: false, disabled: false, open: false, textContent: '',
      classList: { toggle: noop }, querySelector: () => ({ disabled: false }),
    })
    return nodes.get(id)
  }
  const context = vm.createContext({
    $, URLSearchParams, t: value => value, document: { querySelectorAll: () => [] },
    state: null, reconnectFailure: null, currentId: 'thread-a', currentHost: 'local',
    listRows: [], chatTimeline: null, contextUsageControl: { update: noop },
    fastModeControl: {}, visibleChat: () => false, sourceLabel: () => '',
    chatKey: () => 'local|thread-a', sending: false, attachments: { ready: () => true },
    catalogStarted: true, workModes: { render: noop }, workbench: { current: {} },
    renderApprovals: noop, renderQueue: noop, toast: noop,
    sessionUrl: (id, action, host) => `/api/sessions/${id}/${action}?host=${host}`,
  })
  vm.runInContext(accessSource + '\n' + renderSource + '\n' + reconnectSource, context)
  return { context, $ }
}

test('activation deadline aborts the request once and retains a useful timeout error', async () => {
  let calls = 0, sent
  const { context, clock } = apiContext(async (url, options) => {
    calls++; sent = options
    return blocked(options.signal)
  })
  const outer = new AbortController()
  const result = context.api('/reconnect', { activate: true }, outer.signal,
    { timeoutMs: 60000, timeoutMessage: '会话连接超时，请检查电脑上的聊天状态后重试。' })
  const rejected = assert.rejects(result, error => error.name === 'TimeoutError' && error.message.startsWith('会话连接超时'))
  clock.fire(60000)
  await rejected
  assert.equal(calls, 1, 'An activation timeout must not replay the POST')
  assert.equal(sent.signal.aborted, true)
  assert.equal(outer.signal.aborted, false)
  assert.equal(sent.headers['X-CSRF-Token'], 'csrf')
  assert.equal(clock.pending.size, 0)
})

test('the deadline also bounds reading a response body', async () => {
  const { context, clock } = apiContext(async (url, options) =>
    ({ ok: true, json: () => blocked(options.signal) }))
  const result = context.api('/changes', undefined, undefined, { timeoutMs: 25000 })
  await Promise.resolve()
  const rejected = assert.rejects(result, error => error.name === 'TimeoutError')
  clock.fire(25000)
  await rejected
  assert.equal(clock.pending.size, 0)
})

test('switching chats preserves cancellation instead of reporting a timeout', async () => {
  const { context, clock } = apiContext(async (url, options) => blocked(options.signal))
  const outer = new AbortController()
  const result = context.api('/reconnect', { activate: true }, outer.signal, { timeoutMs: 60000 })
  const rejected = assert.rejects(result, error => error.name === 'AbortError')
  outer.abort()
  await rejected
  assert.equal(clock.pending.size, 0)
})

test('ordinary writes keep their original signal and do not acquire a timeout or retry', async () => {
  let calls = 0, sent
  const { context, clock } = apiContext(async (url, options) => {
    calls++; sent = options
    return { ok: true, json: async () => ({ accepted: true }) }
  })
  const outer = new AbortController()
  const result = await context.api('/send', { text: 'draft' }, outer.signal)
  assert.equal(result.accepted, true)
  assert.equal(sent.signal, outer.signal)
  assert.equal(calls, 1)
  assert.equal(clock.pending.size, 0)
})

test('API errors preserve structured desktop connection diagnostics', async () => {
  const { context } = apiContext(async () => ({
    ok: false, status: 409,
    json: async () => ({
      error: controlChannelError, code: 'desktop_unavailable',
      connectionErrorCode: 'desktop_endpoint_missing', stage: 'connect', retryable: false,
    }),
  }))
  await assert.rejects(context.api('/api/sessions', { id: 'request-a' }), error => {
    assert.equal(error.message, controlChannelError)
    assert.equal(error.status, 409)
    assert.equal(error.connectionErrorCode, 'desktop_endpoint_missing')
    assert.equal(error.stage, 'connect')
    assert.equal(error.retryable, false)
    return true
  })
})

test('desktop activation failures remain visible and cannot enable sending from a stale loading snapshot', () => {
  const { context, $ } = uiContext()
  const loading = { ...connectedView(), connected: false, activating: true, connecting: true }
  context.reconnectFailure = '桌面协议不兼容'
  context.renderState(loading)
  assert.equal($('notice-text').textContent, '桌面协议不兼容')
  assert.equal($('status').textContent, '连接失败')
  assert.equal($('send').disabled, true)
  assert.equal(context.state.activating, false)
  assert.equal(context.currentAccess().canReconnect, true)
  assert.equal(context.currentAccess().canSend, false)
  context.renderState(loading)
  assert.equal($('notice-text').textContent, '桌面协议不兼容')
  context.renderState(connectedView())
  assert.equal(context.reconnectFailure, null)
  assert.equal($('notice').hidden, true)
  assert.equal($('send').disabled, false)
})

test('a desktop control error overrides loading and survives later passive snapshots and stream failures', () => {
  const { context, $ } = uiContext()
  const failure = controlChannelError
  const loading = { ...connectedView(), connected: false, activating: true, connecting: true }
  context.renderState({ ...loading, connectionError: failure })
  assert.equal($('notice-text').textContent, failure)
  assert.equal($('status').textContent, '连接失败')
  assert.equal($('send').disabled, true)
  assert.equal($('reconnect').hidden, false)
  assert.equal($('reconnect').disabled, false)
  assert.equal(context.state.activating, false)
  assert.equal(context.currentAccess().canSend, false)
  context.renderState({ ...loading, connectionError: null })
  assert.equal($('notice-text').textContent, failure)
  context.renderState({ ...loading, streamError: '读取会话状态超时，正在重试连接。' })
  assert.equal($('notice-text').textContent, failure)
  assert.equal($('send').disabled, true)
  context.renderState(connectedView())
  assert.equal(context.reconnectFailure, null)
  assert.equal($('notice').hidden, true)
  assert.equal($('send').disabled, false)
})

test('manual retry and its HTTP timeout keep the last desktop control error until a live connection arrives', async () => {
  const { context, $ } = uiContext()
  const failure = controlAccessError
  const view = { ...connectedView(), connected: false, connectionError: failure }
  context.renderState(view)
  const timeline = {
    abort: new AbortController(), meta: view, refreshActions: noop,
    renderMetadata: () => context.renderState(timeline.meta),
  }
  context.chatTimeline = timeline
  let reject
  context.api = () => new Promise((resolve, fail) => { reject = fail })
  const pending = context.reconnectChat()
  assert.equal(context.reconnectFailure, failure)
  timeline.meta = { ...view, connectionError: null, activating: true }
  timeline.renderMetadata()
  assert.equal($('notice-text').textContent, failure)
  assert.equal($('send').disabled, true)
  reject(Object.assign(new Error('会话连接超时'), { name: 'TimeoutError' }))
  await pending
  assert.equal($('notice-text').textContent, failure)
  assert.equal($('reconnect').disabled, false)
  assert.equal(context.currentAccess().canReconnect, true)
  context.renderState(connectedView())
  assert.equal($('send').disabled, false)
})

test('desktop reconnect records its failure and ignores duplicate requests while pending', async () => {
  const { context, $ } = uiContext()
  let reject, calls = 0, options
  context.api = (url, body, signal, deadline) => {
    calls++; options = deadline
    assert.equal(body.activate, true)
    return new Promise((resolve, fail) => { reject = fail })
  }
  const view = { ...connectedView(), connected: false, activating: true }
  context.state = view
  const timeline = {
    abort: new AbortController(), meta: view, refreshActions: noop,
    renderMetadata: () => context.renderState(view),
  }
  context.chatTimeline = timeline
  const pending = context.reconnectChat()
  await context.reconnectChat()
  assert.equal(calls, 1)
  assert.equal(options.timeoutMs, 60000)
  assert.equal($('reconnect').disabled, true)
  reject(new Error('原桌面连接不可用'))
  await pending
  assert.equal($('reconnect').disabled, false)
  assert.equal($('notice-text').textContent, '原桌面连接不可用')
  assert.equal($('send').disabled, true)
})

test('an old chat activation cannot overwrite the new chat error or button', async () => {
  const { context, $ } = uiContext()
  let reject
  context.api = () => new Promise((resolve, fail) => { reject = fail })
  context.state = connectedView()
  const old = { abort: new AbortController() }
  context.chatTimeline = old
  const pending = context.reconnectChat()
  old.abort.abort()
  context.currentId = 'thread-b'
  context.chatTimeline = { abort: new AbortController() }
  context.reconnectFailure = 'new chat error'
  $('reconnect').disabled = true
  reject(new DOMException('The operation was aborted', 'AbortError'))
  await pending
  assert.equal(context.reconnectFailure, 'new chat error')
  assert.equal($('reconnect').disabled, true)
})

test('successful activation refreshes authoritative state before enabling send', async () => {
  const { context, $ } = uiContext()
  const view = { ...connectedView(), connected: false, activating: true }
  context.renderState(view)
  let finishRefresh, refreshes = 0
  context.api = async () => ({ ok: true, connected: true })
  const timeline = {
    abort: new AbortController(), meta: view, refreshActions: noop,
    refreshConnection: () => {
      refreshes++
      return new Promise(resolve => { finishRefresh = resolve })
    },
  }
  context.chatTimeline = timeline
  const pending = context.reconnectChat()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshes, 1)
  assert.equal($('send').disabled, true, 'An activation acknowledgement is not a complete live state')
  assert.equal($('reconnect').disabled, true)
  timeline.meta = connectedView()
  context.renderState(timeline.meta)
  finishRefresh()
  await pending
  assert.equal($('send').disabled, false)
  assert.equal($('reconnect').disabled, false)
})

test('successful old activation cannot refresh the newly selected chat', async () => {
  const { context } = uiContext()
  let finishActivation, refreshes = 0
  context.api = () => new Promise(resolve => { finishActivation = resolve })
  context.state = connectedView()
  const old = {
    abort: new AbortController(),
    refreshConnection: async () => { refreshes++ },
  }
  context.chatTimeline = old
  const pending = context.reconnectChat()
  old.abort.abort()
  context.currentId = 'thread-b'
  context.chatTimeline = { abort: new AbortController() }
  finishActivation({ ok: true, connected: true })
  await pending
  assert.equal(refreshes, 0)
})

function timelineContext() {
  const { context, $ } = uiContext()
  vm.runInContext(timelineSource + '\nthis.ChatTimeline = ChatTimeline;', context)
  const timeline = Object.create(context.ChatTimeline.prototype)
  Object.assign(timeline, {
    abort: new AbortController(), generation: 0, windowRevision: 0, sequence: 4,
    epoch: 'epoch', before: 'epoch.oldest', files: new Map(), rows: new Map(),
    nodes: new Map(), details: new Map(), container: { firstChild: null },
    meta: { ...connectedView(), connected: false, activating: true }, following: true,
    capture: noop, restore: noop, refreshActions: noop, historyStatus: noop, fillRecent: noop,
    url: action => `/chat/${action}?host=local`, renderMeta: view => context.renderState(view),
  })
  context.chatTimeline = timeline
  return { context, $, timeline }
}

test('the initial timeline read has a deadline so a stalled body can be retried', async () => {
  const { timeline } = timelineContext()
  timeline.request = async (url, body, signal, deadline) => {
    assert.match(url, /\/timeline\?host=local&limit=20$/)
    assert.equal(signal, timeline.abort.signal)
    assert.equal(deadline.timeoutMs, 25000)
    return { rows: [] }
  }
  await timeline.read('timeline', { limit: 20 })
})

test('connection refresh preserves the history cursor and applies live controls', async () => {
  const { timeline, $ } = timelineContext()
  timeline.connectionError = 'A previous poll failed'
  timeline.request = async (url, body, signal, deadline) => {
    const params = new URL(url, 'https://example.invalid').searchParams
    assert.equal(params.get('after'), '4')
    assert.equal(params.get('epoch'), 'epoch')
    assert.equal(params.get('start'), 'epoch.oldest')
    assert.equal(deadline.timeoutMs, 25000)
    return { sequence: 5, epoch: 'epoch', rows: [], meta: connectedView() }
  }
  await timeline.refreshConnection()
  assert.equal(timeline.sequence, 5)
  assert.equal(timeline.before, 'epoch.oldest')
  assert.equal(timeline.connectionError, null)
  assert.equal($('send').disabled, false)
})

for (const changed of ['sequence', 'generation', 'windowRevision', 'abort']) {
test(`connection refresh ignores a stale response after ${changed} changes`, async () => {
  const { timeline } = timelineContext()
  let finishRead, applied = 0
  timeline.request = () => new Promise(resolve => { finishRead = resolve })
  timeline.apply = () => { applied++ }
  const pending = timeline.refreshConnection()
  if (changed === 'abort') timeline.abort.abort()
  else timeline[changed] += 2
  finishRead({ sequence: 5, epoch: 'epoch', reset: true, rows: [], meta: connectedView() })
  await pending
  assert.equal(applied, 0)
})
}

test('connection refresh waits for the initial page and skips an already live state', async () => {
  const { timeline } = timelineContext()
  timeline.request = () => assert.fail('No duplicate read should be started')
  timeline.sequence = -1
  await timeline.refreshConnection()
  timeline.sequence = 4
  timeline.starting = true
  await timeline.refreshConnection()
  timeline.starting = false
  timeline.meta = connectedView()
  await timeline.refreshConnection()
})

test('a delayed poll cannot reset a newer refresh from the same timeline epoch', async () => {
  const { timeline } = timelineContext()
  let finishPoll, reads = 0, applied = 0
  timeline.active = () => true
  timeline.apply = () => { applied++ }
  timeline.request = () => {
    reads++
    if (reads === 1) return new Promise(resolve => { finishPoll = resolve })
    timeline.abort.abort()
    return Promise.resolve({})
  }
  const pending = timeline.updates()
  timeline.sequence = 6
  finishPoll({ sequence: 5, epoch: 'epoch', reset: true, rows: [], meta: connectedView() })
  await pending
  assert.equal(applied, 0)
  assert.equal(timeline.sequence, 6)
})

test('connection refresh still accepts a new timeline epoch after a gateway restart', async () => {
  const { timeline } = timelineContext()
  let applied
  timeline.request = async () => ({
    sequence: 1, epoch: 'restarted', reset: true, rows: [], meta: connectedView(),
  })
  timeline.apply = (page, reset) => { applied = { page, reset } }
  await timeline.refreshConnection()
  assert.equal(applied.page.epoch, 'restarted')
  assert.equal(applied.reset, true)
})

test('activation failure before the first snapshot also blocks keyboard submission', async () => {
  const { context, $ } = uiContext()
  context.api = async () => { throw new Error(controlChannelError) }
  context.chatTimeline = { abort: new AbortController() }
  await context.reconnectChat()
  assert.equal($('notice-text').textContent, controlChannelError)
  assert.equal($('send').disabled, true)
  assert.equal(context.currentAccess().canSend, false)
  assert.equal(context.currentAccess().canReconnect, true)
  context.api = async () => { throw Object.assign(new Error('会话连接超时'), { name: 'TimeoutError' }) }
  await context.reconnectChat()
  assert.equal($('notice-text').textContent, controlChannelError)
  assert.equal($('reconnect').disabled, false)
})

test('timeline poll failure blocks stale state, then a fresh snapshot restores controls', async () => {
  const { context, $ } = uiContext()
  vm.runInContext(timelineSource + '\nthis.ChatTimeline = ChatTimeline;', context)
  const timeline = Object.create(context.ChatTimeline.prototype)
  let reads = 0
  const snapshots = []
  Object.assign(timeline, {
    abort: new AbortController(), active: () => true, generation: 0, windowRevision: 0,
    sequence: 1, epoch: 'epoch', before: null, files: new Map(), rows: new Map(),
    nodes: new Map(), details: new Map(), container: { firstChild: null },
    meta: { ...connectedView(), activating: true }, following: true,
    capture: noop, restore: noop, refreshActions: noop, historyStatus: noop, fillRecent: noop,
    url: action => `/chat/${action}?host=local`, status: text => { $('status').textContent = text },
    renderMeta(view) {
      snapshots.push(view)
      context.renderState(view)
      if (snapshots.length === 1) {
        assert.equal($('send').disabled, true)
        assert.equal(context.state.activating, false)
        assert.equal(context.state.connected, false)
        assert.equal($('notice').hidden, false)
      }
    },
    request: async (url, body, signal, deadline) => {
      reads++
      assert.equal(deadline.timeoutMs, 25000)
      if (reads === 1) throw new TypeError('Network connection lost')
      return { sequence: 2, epoch: 'epoch', rows: [], meta: connectedView() }
    },
    pause: async ms => {
      assert.ok(reads > 0 && reads <= 2, 'Unexpected polling failure in the fixture')
      if (ms === 200) timeline.abort.abort()
    },
  })
  context.chatTimeline = timeline
  await timeline.updates()
  assert.equal(reads, 2)
  assert.match(snapshots[0].streamError, /会话状态连接已中断/)
  assert.equal(snapshots[1].streamError, null)
  assert.equal($('send').disabled, false)
  assert.equal($('notice').hidden, true)
})

test('failed status polling never replaces a known desktop control error with a generic reconnect label', async () => {
  const { context, $ } = uiContext()
  vm.runInContext(timelineSource + '\nthis.ChatTimeline = ChatTimeline;', context)
  const timeline = Object.create(context.ChatTimeline.prototype)
  const failure = '桌面 App 未连接，请打开 Codex App。'
  Object.assign(timeline, {
    abort: new AbortController(), active: () => true, generation: 0, windowRevision: 0,
    sequence: 1, epoch: 'epoch', before: null, files: new Map(),
    meta: { ...connectedView(), connected: false, activating: true, connectionError: failure },
    url: action => `/chat/${action}?host=local`,
    status: text => { $('status').textContent = text },
    renderMeta: view => context.renderState(view), refreshActions: noop,
    request: async () => { throw new TypeError('Network connection lost') },
    pause: async () => {
      assert.equal($('status').textContent, '连接失败')
      assert.equal($('notice-text').textContent, failure)
      assert.equal($('send').disabled, true)
      assert.equal(context.currentAccess().canReconnect, true)
      timeline.abort.abort()
    },
  })
  context.chatTimeline = timeline
  await timeline.updates()
})

for (const [stage, beforeCreation] of [[undefined, false], ['connect', true], ['initialize', true], ['unknown', false]]) {
test(`new chat ${stage || 'unclassified'} failure retains its cause and retries only explicitly with the original request ID`, async () => {
  const { context, $ } = uiContext()
  const failure = controlChannelError
  const storage = new Map(), requests = []
  context.creatingChat = false
  context.setLanguageBusy = noop
  context.uuid = () => 'request-a'
  context.sessionStorage = {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  }
  context.document.querySelector = () => $('close-new-chat')
  $('new-chat-form').querySelectorAll = () => [$('new-chat-submit')]
  $('new-chat-project').value = 'local|independent'
  $('new-chat-title').value = '新聊天'
  $('new-chat-type').value = 'desktop'
  $('new-chat-dialog').open = true
  context.api = async (url, body) => {
    assert.equal(url, '/api/sessions')
    requests.push(body)
    throw Object.assign(new Error(failure), stage ? { connectionErrorCode: 'desktop_endpoint_missing', stage, retryable: false } : {})
  }
  vm.runInContext(createSource, context)
  await $('new-chat-form').onsubmit({ preventDefault: noop })
  const expected = failure + (beforeCreation ? '' : '；若结果不确定，请先刷新列表检查，避免重复创建。')
  assert.equal($('new-chat-error').textContent, expected)
  assert.equal(requests.length, 1, 'The frontend must never automatically retry a creation')
  assert.equal($('new-chat-submit').disabled, false)
  assert.equal($('new-chat-dialog').open, true)
  assert.equal(context.creatingChat, false)
  await $('new-chat-form').onsubmit({ preventDefault: noop })
  assert.equal(requests.length, 2)
  assert.equal(requests[0].id, requests[1].id)
  assert.equal($('new-chat-error').textContent, expected)
})
}
