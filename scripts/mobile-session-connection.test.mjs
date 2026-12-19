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
const toastSource = section('function toast(', '\nfunction renderHostErrors(')
const accessSource = section('function sessionAccess(', '\nfunction sourceLabel(')
const renderSource = section('function renderState(', "\n$('send-mode').onchange=")
const queueSource = section('function renderDesktopQueue(view)', "\n$('composer').onsubmit=")
const renderQueueSource = section('function renderQueue(rows)', '\nfunction uuid()')
const queueResultSource = section('function desktopQueueResultText(', '\nfunction desktopQueueTextUnconfirmed(')
const composerSource = section("$('composer').onsubmit=", "\n$('message').onkeydown=")
const draftSource = readFileSync(new URL('../mobile-bridge/web/features/chat/composer-drafts.js', import.meta.url), 'utf8')
const attachmentSource = readFileSync(new URL('../mobile-bridge/web/features/chat/attachments.js', import.meta.url), 'utf8')
const modesSource = readFileSync(new URL('../mobile-bridge/web/features/chat/modes.js', import.meta.url), 'utf8')
const attachmentWiring = section('const attachments=new ChatAttachments(', '\nfunction visibleChat()')
const keydownSource = section("$('message').onkeydown=", "\n$('stop').onclick=")
const draftBindingSource = section('function saveDraft()', '\nlet catalogStarted=')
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
  const node = () => ({
    value: 'send', hidden: false, disabled: false, open: false, textContent: '', children: [], listeners: new Map(),
    classList: { toggle: noop }, querySelector: () => ({ disabled: false }),
    append(...children) { this.children.push(...children) },
    replaceChildren(...children) { this.children = children },
    setAttribute: noop,
    addEventListener(type, callback) { this.listeners.set(type, callback) },
    requestSubmit() { return this.onsubmit({ preventDefault: noop }) },
  })
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, node())
    return nodes.get(id)
  }
  const desktopQueueUI = { form: $('composer'), input: $('message'), status: $('send-error'), button: $('send') }
  desktopQueueUI.input.value = ''
  const storage = new Map()
  const toasts = []
  let toastText = ''
  Object.defineProperty($('toast'), 'textContent', {
    get: () => toastText,
    set: text => { toastText = text; toasts.push(text) },
  })
  const context = vm.createContext({
    $, URLSearchParams, t: value => value, document: { querySelectorAll: () => [], createElement: node },
    BridgeI18n: { t: value => value },
    state: null, reconnectFailure: null, currentId: 'thread-a', currentHost: 'local',
    listRows: [], chatTimeline: null, contextUsageControl: { update: noop },
    fastModeControl: {}, visibleChat: () => false, sourceLabel: () => '',
    desktopQueueUI, desktopQueueAttempts: new Map(),
    draftGateway: 'gateway-a', codexDraftScope: null, composerDrafts: null,
    codexProvisionalDrafts: new Map(), codexDraftTouched: false, selectedSkills: new Set(),
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    window: {}, saveDraft: noop, bumpRecency: noop,
    chatKey: (id=context.currentId,host=context.currentHost) => host+'|'+id,
    sending: false, attachments: { ready: () => true, ids: () => [] },
    catalogStarted: true, workModes: { render: noop }, workbench: { current: {} },
    renderApprovals: noop, renderQueue: noop,
    setTimeout: () => 1, clearTimeout: noop,
    sessionUrl: (id, action, host) => `/api/sessions/${id}/${action}?host=${host}`,
  })
  vm.runInContext(
    ['let desktopQueueAttempt=null,desktopQueueBusy=false;', toastSource, accessSource, renderSource, queueSource, composerSource, keydownSource, reconnectSource].join('\n'),
    context,
  )
  desktopQueueUI.input.oninput = context.desktopQueueInputChanged
  return { context, $, toasts }
}

function queueContext(api) {
  const { context, $, toasts } = uiContext()
  context.state = { desktopQueueAvailable: true, connected: false }
  context.api = api
  context.uuid = (() => {
    let next = 0
    return () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  })()
  context.renderDesktopQueue(context.state)
  return { context, $, toasts, ui: context.desktopQueueUI }
}

function queueCardsContext(api = noop) {
  const queued = {
    children: [],
    replaceChildren() { this.children = [] },
    append(...nodes) { this.children.push(...nodes) },
  }
  const context = vm.createContext({
    $: id => id === 'queued' ? queued : {},
    currentId: 'thread-a', currentHost: 'local',
    draftGateway: 'gateway-a', codexDraftScope: { account: 'account-a' },
    desktopQueueActivations: new Set(), chatTimeline: null, toast: noop,
    chatKey: (id, host) => host + '|' + id,
    sessionUrl: (id, action, host) => `/api/sessions/${id}/${action}?host=${host}`,
    api, t: value => value,
    el: (tag, cls, text) => ({
      tag, cls, textContent: text, open: false, children: [],
      append(...nodes) { this.children.push(...nodes) },
    }),
    window: { BridgeSharedRelay: false },
  })
  vm.runInContext(queueResultSource + '\n' + renderQueueSource, context)
  return { context, queued }
}

test('desktop queue uses the original composer without replacing its draft', () => {
  const { context, ui } = queueContext(noop)
  ui.input.value = 'existing draft'
  context.renderDesktopQueue({ desktopQueueAvailable: true, connected: false })
  assert.equal(ui.form.hidden, false)
  assert.equal(ui.input.value, 'existing draft')
  context.renderDesktopQueue({ desktopQueueAvailable: false, connected: false })
  assert.equal(ui.form.hidden, false)
  assert.equal(ui.input.value, 'existing draft')
  context.renderDesktopQueue({ desktopQueueAvailable: true, connected: true })
  assert.equal(ui.form.hidden, false)
})

test('fresh timeline queue metadata enables text in the original composer without granting live controls', () => {
  const { context, $ } = uiContext()
  const view = {
    ...connectedView(), connected: false, desktopQueueAvailable: true,
    connectionError: 'Desktop live sync unavailable',
  }
  context.renderState(view)
  const ui = context.desktopQueueUI
  assert.equal($('status').textContent, '文本发送')
  assert.equal($('notice-text').textContent, view.connectionError)
  assert.equal($('reconnect').hidden, true)
  assert.equal($('composer').hidden, false)
  assert.equal(context.currentAccess().canSend, false)
  assert.equal(ui.input.disabled, false)
  assert.equal($('attach-button').disabled, true)
  assert.equal($('model-button').disabled, true)
  context.renderState(connectedView())
  assert.equal($('composer').hidden, false)
  assert.equal(ui.input.disabled, false)
})

test('a newly supported build restores only the controls provided by the adapter', () => {
  const { context, $ } = uiContext()
  context.renderState({ ...connectedView(), connected: false, desktopQueueAvailable: true,
    connectionErrorCode: 'desktop_version_unsupported', connectionError: 'Unsupported' })
  assert.equal($('reconnect').hidden, false)
  const view = connectedView()
  context.renderState({ ...view, access: { ...view.access, canChangeModel: true, canAttach: false } })
  assert.equal($('notice').hidden, true)
  assert.equal($('model-button').disabled, false)
  assert.equal($('attach-button').disabled, true)
  assert.equal($('message').disabled, false)
})

test('missing desktop port keeps text sending and displays recovery guidance with a retry action', async () => {
  const { context, $ } = uiContext()
  const view = {
    ...connectedView(), connected: false, desktopQueueAvailable: true,
    connectionErrorCode: 'desktop_debug_not_enabled',
    connectionError: '当前 Codex 未开启桌面连接端口，请通过高阁启动或重启 Codex 后重试。',
  }
  context.renderState(view)
  assert.equal($('status').textContent, '文本发送')
  assert.equal($('notice-text').textContent, view.connectionError)
  assert.equal($('reconnect').hidden, false)
  assert.equal($('model-button').disabled, true)
  assert.equal($('attach-button').disabled, true)
  const requests = []
  context.api = async (...args) => { requests.push(args); return { ok: true } }
  const timeline = {
    abort: new AbortController(), meta: view, refreshActions: noop,
    refreshConnection: async () => {
      timeline.meta = connectedView()
      context.renderState(timeline.meta)
    },
    renderMetadata: () => context.renderState(timeline.meta),
  }
  context.chatTimeline = timeline
  await context.reconnectChat()
  assert.equal(requests.length, 1)
  assert.equal(requests[0][1].activate, true)
  assert.equal($('status').textContent, '已连接')
  assert.equal($('model-button').disabled, false)
  assert.equal($('attach-button').disabled, false)
  assert.equal($('notice').hidden, true)
})

test('an interrupted timeline disables the text queue until subscription recovers', async () => {
  let writes = 0
  const { context, $ } = uiContext()
  context.api = async () => { writes++; return { status: 'unknown' } }
  context.uuid = () => '00000000-0000-4000-8000-000000000001'
  const view = {
    ...connectedView(), connected: false, desktopQueueAvailable: true,
    connectionError: 'Desktop live sync unavailable',
  }
  context.renderState(view)
  const ui = context.desktopQueueUI
  ui.input.value = 'pending queue draft'
  const streamError = '会话状态连接已中断，正在重试；确认恢复前无法发送。'
  context.renderState({ ...view, streamError })
  assert.equal($('status').textContent, '连接失败')
  assert.equal($('notice-text').textContent, streamError)
  assert.equal(ui.form.hidden, false)
  assert.equal(ui.button.disabled, true)
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(writes, 0)

  context.renderState(view)
  assert.equal(ui.input.value, 'pending queue draft')
  assert.equal(ui.button.disabled, false)
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(writes, 1)
})

test('unknown desktop queue results block same-text resubmission until the text is edited', async () => {
  const requests = []
  const { context, ui } = queueContext(async (url, body) => {
    requests.push({ url, body: { ...body } })
    return { status: 'unknown' }
  })
  ui.input.value = 'plain text only'
  context.renderDesktopQueue(context.state)
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests.length, 1, 'An unknown result must not trigger an automatic retry')
  assert.equal(ui.status.textContent, '提交结果未确认。请先检查原聊天；确认没有该消息后，修改文本再重新发送')
  assert.equal(ui.button.disabled, true, 'The same unconfirmed text cannot be submitted again')
  assert.equal(ui.input.disabled, false, 'The user can edit the text')
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests.length, 1, 'Submitting the form directly cannot bypass the disabled control')
  assert.equal(requests[0].url, '/api/sessions/thread-a/desktop-queue?host=local')
})

test('a persisted unknown desktop queue entry blocks same-text resubmission after reload', () => {
  const { context, ui } = queueContext(noop)
  context.state.submissions = [{ id: 'previous-id', text: 'plain text', status: 'unknown' }]
  ui.input.value = 'plain text'

  context.renderDesktopQueue(context.state)
  assert.equal(ui.button.disabled, true)
  ui.input.value = 'plain text edited'
  ui.input.oninput()
  assert.equal(ui.button.disabled, false)
})

test('editing an unconfirmed message gives it a new submission ID', async () => {
  const requests = []
  let response = { status: 'unknown' }
  const { context, ui, toasts } = queueContext(async (_url, body) => {
    requests.push({ ...body })
    return response
  })
  ui.input.value = 'first'
  await ui.form.onsubmit({ preventDefault: noop })
  const firstId = requests[0].id
  ui.input.value = 'edited'
  ui.input.oninput()
  assert.equal(ui.button.disabled, false)
  assert.equal(ui.status.textContent, '')
  assert.equal(toasts.at(-1), '文本已修改。点击发送会创建新的提交请求。')
  response = { status: 'desktop-queued' }
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests.length, 2)
  assert.notEqual(requests[1].id, firstId)
  assert.equal(requests[1].text, 'edited')
  assert.equal(ui.status.textContent, '')
  assert.match(toasts.at(-1), /消息已入队/)
  assert.equal(ui.input.value, '')
})

test('a confirmed desktop queue entry can open its original chat without resending or ignoring the message', async () => {
  const requests = []
  let finish
  const { context, queued } = queueCardsContext((url, body) => {
    requests.push({ url, body }); return new Promise(resolve => { finish = resolve })
  })

  context.renderQueue([{ id: 'queue-1', text: 'plain text', status: 'desktop-queued' }])

  const [history] = queued.children
  assert.equal(history.tag, 'details')
  assert.equal(history.open, false)
  assert.equal(history.children[0].textContent, '发送记录（1）')
  const card = history.children[1]
  assert.equal(card.children[0].textContent, '已提交到桌面队列')
  assert.ok(card.children.some(node => node.textContent === '消息已入队，尚未确认桌面开始处理。'))
  assert.equal(card.children.some(node => node.tag === 'button' && node.textContent === '忽略'), false)
  const open = card.children.find(node => node.tag === 'button')
  assert.equal(open.textContent, '打开原聊天')
  const pending = open.onclick()
  await open.onclick()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/api/sessions/thread-a/reconnect?host=local')
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), { activate: true })
  assert.equal(open.disabled, true)
  finish({ ok: true, connected: false })
  await pending
  assert.equal(open.disabled, false)
})

test('successful queue records are grouped while unconfirmed, failed activation and pending messages remain visible', () => {
  const { context, queued } = queueCardsContext()
  context.renderQueue([
    { id: 'queued-a', text: 'same text', status: 'desktop-queued', activationStatus: 'requested' },
    { id: 'unknown', text: 'same text', status: 'unknown' },
    { id: 'failed', text: 'failed activation', status: 'desktop-queued', activationStatus: 'failed' },
    { id: 'queued-b', text: 'same text', status: 'desktop-queued' },
    { id: 'pending', text: 'waiting for current turn', status: 'queued' },
  ])
  assert.deepEqual(queued.children.slice(0, 3).map(card => card.children[0].textContent),
    ['发送结果待确认', '已提交到桌面队列', '等待当前任务完成'])
  assert.ok(queued.children[1].children.some(node => node.cls === 'error' && /自动打开桌面聊天失败/.test(node.textContent)))
  const history = queued.children[3]
  assert.equal(history.tag, 'details')
  assert.equal(history.open, false)
  assert.equal(history.children[0].textContent, '发送记录（2）')
  assert.equal(history.children.length, 3, 'Identical text with different IDs remains two distinct receipts')
  assert.equal(history.children[1].children[1].textContent, 'same text')
  assert.equal(history.children[2].children[1].textContent, 'same text')
  context.renderQueue([{ id: 'unknown', text: 'unconfirmed', status: 'unknown' }])
  assert.equal(queued.children.length, 1)
  assert.equal(queued.children[0].tag, 'div')
})

test('receipt expansion survives an unchanged refresh but resets for changed records, chats and accounts', () => {
  const { context, queued } = queueCardsContext()
  const rows = [{ id: 'queued-a', text: 'receipt', status: 'desktop-queued' }]
  context.renderQueue(rows)
  queued.children[0].open = true
  context.renderQueue(structuredClone(rows))
  assert.equal(queued.children[0].open, true)
  const changed = [...rows, { id: 'queued-b', text: 'receipt', status: 'desktop-queued' }]
  context.renderQueue(changed)
  assert.equal(queued.children[0].open, false)
  queued.children[0].open = true
  context.currentId = 'thread-b'
  context.renderQueue(changed)
  assert.equal(queued.children[0].open, false)
  queued.children[0].open = true
  context.codexDraftScope.account = 'account-b'
  context.renderQueue(changed)
  assert.equal(queued.children[0].open, false)
  queued.children[0].open = true
  context.renderQueue([])
  context.renderQueue(changed)
  assert.equal(queued.children[0].open, false)
})

test('queue progress and confirmed submission do not appear as errors or replay on metadata refresh', async () => {
  let complete
  const { context, ui, toasts, $ } = queueContext(() => new Promise(resolve => { complete = resolve }))
  ui.input.value = 'original message'
  ui.status.textContent = 'old failure'
  const pending = ui.form.onsubmit({ preventDefault: noop })
  assert.equal(ui.status.textContent, '')
  assert.equal(ui.button.disabled, true)
  assert.equal(toasts.length, 0)
  complete({ status: 'desktop-queued', activationStatus: 'requested' })
  await pending
  assert.equal(ui.status.textContent, '')
  assert.match(toasts[0], /消息已入队/)
  assert.doesNotMatch(toasts[0], /已经执行|已连接/)
  context.renderState({ ...connectedView(), connected: false, desktopQueueAvailable: true })
  assert.equal(toasts.length, 1)
  assert.equal(ui.status.textContent, '')
  assert.equal($('toast').hidden, false)
  context.currentId = 'thread-b'
  context.renderDesktopQueue(context.state)
  assert.equal($('toast').hidden, true, 'The prior chat receipt must not remain visible in another chat')
})

test('switching queue scope preserves unrelated toasts even when they replace a queue receipt', () => {
  const { context, $ } = queueContext(noop)
  context.toast('queue receipt', context.desktopQueueUI.scope)
  assert.equal(context.toast.scope, context.desktopQueueUI.scope)
  context.toast('new chat creation failed')
  assert.equal(context.toast.scope, null, 'An ordinary toast must clear the earlier queue marker')
  context.currentId = 'thread-b'
  context.renderDesktopQueue(context.state)
  assert.equal($('toast').hidden, false)
  assert.equal($('toast').textContent, 'new chat creation failed')

  context.toast('chat created')
  context.codexDraftScope = { account: 'account-b' }
  context.renderDesktopQueue(context.state)
  assert.equal($('toast').hidden, false)
  assert.equal($('toast').textContent, 'chat created')
})

test('a definite desktop queue rejection shows its error and allows a safe retry', async () => {
  let requests = 0
  const rejection = Object.assign(new Error('Message exceeds supported size'), { status: 413 })
  const { context, ui } = queueContext(async () => {
    requests++
    throw rejection
  })
  ui.input.value = 'plain text'

  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests, 1)
  assert.equal(ui.status.textContent, rejection.message)
  assert.equal(ui.button.disabled, false)
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests, 2, 'A definite server rejection can be retried without changing the text')
})

test('the original composer refuses to silently drop attachments or selected skills', async () => {
  let requests = 0
  const { context, ui } = queueContext(async () => { requests++ })
  ui.input.value = 'draft with an attachment'
  context.attachments.ids = () => ['upload-1']
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests, 0)
  assert.match(ui.status.textContent, /请移除后发送文字/)
  assert.equal(ui.input.value, 'draft with an attachment')
  context.attachments.ids = () => []
  context.selectedSkills.add('skill-1')
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(requests, 0)
})

test('queued messages distinguish a requested desktop activation from a failed activation', async () => {
  for (const activationStatus of ['requested', 'failed']) {
    const { ui, toasts } = queueContext(async () => ({ status: 'desktop-queued', activationStatus }))
    ui.input.value = 'original message'
    await ui.form.onsubmit({ preventDefault: noop })
    assert.equal(ui.input.value, '')
    if (activationStatus === 'failed') {
      assert.match(ui.status.textContent, /自动打开桌面聊天失败.*无需重发/)
      assert.equal(toasts.length, 0)
    } else {
      assert.equal(ui.status.textContent, '')
      assert.match(toasts.at(-1), /已请求桌面加载.*聊天记录中查看回复/)
    }
    assert.doesNotMatch(ui.status.textContent, /已经执行|已连接/)
  }
})

test('late queue completion clears only the submitted chat draft, leaving the new chat untouched', async () => {
  let complete
  const { context, ui, toasts } = queueContext(() => new Promise(resolve => { complete = resolve }))
  ui.input.value = 'chat a message'
  context.sessionStorage.setItem('draft:local|thread-a', ui.input.value)
  const sending = ui.form.onsubmit({ preventDefault: noop })
  context.currentId = 'thread-b'
  ui.input.value = 'chat b draft'
  ui.status.textContent = 'chat b status'
  context.renderDesktopQueue(context.state)
  complete({ status: 'desktop-queued', activationStatus: 'requested' })
  await sending
  assert.equal(ui.input.value, 'chat b draft')
  assert.equal(ui.status.textContent, 'chat b status')
  assert.equal(toasts.length, 0, 'A late receipt must not produce a success toast in another chat')
  assert.equal(context.sessionStorage.getItem('draft:local|thread-a'), null)
  assert.equal(context.sessionStorage.getItem('pending:local|thread-a'), null)
})

test('switching away and back retains the unknown-text replay guard', async () => {
  const { context, ui } = queueContext(async () => ({ status: 'unknown' }))
  ui.input.value = 'unconfirmed'
  await ui.form.onsubmit({ preventDefault: noop })
  context.currentId = 'thread-b'
  context.renderDesktopQueue(context.state)
  context.currentId = 'thread-a'
  context.renderDesktopQueue(context.state)
  assert.equal(ui.button.disabled, true)
})

test('a durable queue draft changed during submission is preserved on confirmation', async () => {
  let complete
  const { context, ui } = queueContext(() => new Promise(resolve => { complete = resolve }))
  vm.runInContext(draftSource + '\nglobalThis.composerDrafts=new ComposerDrafts(sessionStorage);', context)
  context.codexDraftScope = { gateway: 'gateway-a', provider: 'codex', account: 'account-a', host: 'local', session: 'thread-a' }
  context.saveDraft = () => context.composerDrafts.save(context.codexDraftScope, { text: ui.input.value })
  context.renderDesktopQueue(context.state)
  ui.input.value = 'submitted'
  const sending = ui.form.onsubmit({ preventDefault: noop })
  ui.input.value = 'newer draft'
  context.saveDraft()
  complete({ status: 'desktop-queued' })
  await sending
  assert.equal(ui.input.value, 'newer draft')
  assert.equal(context.composerDrafts.load(context.codexDraftScope).text, 'newer draft')
  assert.equal(context.composerDrafts.pending(context.codexDraftScope), null)
})

test('a definite failure can retry with the same ID and clear the durable pending record', async () => {
  const ids = []
  const { context, ui } = queueContext(async (_url, body) => {
    ids.push(body.id)
    if (ids.length === 1) throw Object.assign(new Error('try again'), { status: 400 })
    return { status: 'desktop-queued' }
  })
  vm.runInContext(draftSource + '\nglobalThis.composerDrafts=new ComposerDrafts(sessionStorage);', context)
  context.codexDraftScope = { gateway: 'gateway-a', provider: 'codex', account: 'account-a', host: 'local', session: 'thread-a' }
  context.saveDraft = () => context.composerDrafts.save(context.codexDraftScope, { text: ui.input.value })
  context.renderDesktopQueue(context.state)
  ui.input.value = 'retry me'
  await ui.form.onsubmit({ preventDefault: noop })
  await ui.form.onsubmit({ preventDefault: noop })
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
  assert.equal(context.composerDrafts.pending(context.codexDraftScope), null)
  assert.equal(ui.input.value, '')
})

test('actual attachment wiring cannot re-enable uploads through render, paste, drop or file input', async () => {
  const { context, $ } = uiContext()
  let uploads = 0
  context.uploadAttachmentWithRetry = async () => { uploads++; return {} }
  context.uuid = () => 'file-1'
  vm.runInContext(attachmentSource + '\n' + attachmentWiring + '\nglobalThis.realAttachments=attachments;', context)
  context.realAttachments.open('local|thread-a')
  const view = { ...connectedView(), connected: false, desktopQueueAvailable: true }
  context.renderState(view)
  $('message').value = 'text draft'
  context.realAttachments.render()
  assert.equal($('attach-button').disabled, true)
  assert.equal($('message').disabled, false)
  assert.equal($('send').disabled, false)

  const file = { name: 'image.png', size: 12 }
  $('message').listeners.get('paste')({ clipboardData: { files: [file] }, preventDefault: noop })
  $('composer').listeners.get('drop')({ dataTransfer: { files: [file] }, preventDefault: noop })
  $('attachment-input').files = [file]
  $('attachment-input').onchange()
  assert.equal(context.realAttachments.rows.length, 0)
  assert.equal(uploads, 0)
  assert.match($('send-error').textContent, /暂不支持附件/)

  context.renderState(connectedView())
  context.realAttachments.render()
  assert.equal($('attach-button').disabled, false)
  $('attachment-input').onchange()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(uploads, 1, 'Live attachments retain their existing upload behavior')
})

test('actual work-mode rerenders retain read-only capability limits and restore live controls', () => {
  const { context, $ } = uiContext()
  vm.runInContext(modesSource + `
    globalThis.workModes=new WorkModes({select:$('work-mode'),hint:$('mode-hint'),
      goalRoot:$('goal-state'),goalToggle:$('goal-toggle'),storage:sessionStorage});
  `, context)
  context.workModes.open('local|thread-a')
  context.renderState({ ...connectedView(), connected: false, desktopQueueAvailable: true })
  context.workModes.selection = 'plan'
  context.workModes.render()
  assert.equal($('work-mode').disabled, true)
  assert.equal($('work-mode').value, 'default')
  assert.equal($('send-mode').disabled, true)
  assert.equal($('permissions-button').disabled, true)
  context.renderState(connectedView())
  context.workModes.render()
  assert.equal($('work-mode').disabled, false)
  assert.equal($('work-mode').value, 'plan')
})

test('the original keyboard shortcut reaches the text queue and ordinary Enter does not submit', async () => {
  let requests = 0
  const { context, ui } = queueContext(async () => { requests++; return { status: 'desktop-queued' } })
  context.renderState({ ...connectedView(), connected: false, desktopQueueAvailable: true })
  ui.input.value = 'keyboard draft'
  ui.input.onkeydown({ key: 'Enter', preventDefault: noop })
  assert.equal(requests, 0)
  ui.input.onkeydown({ key: 'Enter', ctrlKey: true, preventDefault: noop })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 1)
  assert.equal(ui.input.value, '')
  assert.equal(context.currentAccess().canSend, false, 'The keyboard path chooses the queue without granting live send access')
})

test('repeated real draft binding leaves the current text and queue result message intact', () => {
  const { context, $ } = uiContext()
  vm.runInContext(draftSource + '\nglobalThis.composerDrafts=new ComposerDrafts(sessionStorage);\n' + draftBindingSource, context)
  context.codexDraftScope = { gateway: 'gateway-a', provider: 'codex', account: 'account-a', host: 'local', session: 'thread-a' }
  $('message').value = 'still editing'
  $('send-error').textContent = 'existing queue result'
  const view = { ...connectedView(), connected: false, desktopQueueAvailable: true, draftAccountIdentity: 'account-a' }
  context.renderState(view)
  context.renderState(view)
  assert.equal($('message').value, 'still editing')
  assert.equal($('send-error').textContent, 'existing queue result')
  assert.equal($('message').disabled, false)
})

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

test('unsupported live sync from automatic reconnect is silent when timeline confirms text queue', async () => {
  const { context, $ } = uiContext()
  const toasts = []
  const error = Object.assign(new Error('Desktop live sync unavailable'), {
    connectionErrorCode: 'desktop_version_unsupported',
  })
  context.toast = text => toasts.push(text)
  context.api = async () => { throw error }
  const timeline = {
    abort: new AbortController(), meta: null, refreshActions: noop,
    refreshConnection: async () => assert.fail('Initial timeline already verified the queue'),
    renderMetadata: () => context.renderState(timeline.meta),
  }
  context.chatTimeline = timeline
  let finishRead
  const firstRead = new Promise(resolve => { finishRead = resolve })
  const pending = context.reconnectChat(timeline,firstRead)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(toasts, [])
  timeline.meta = { ...connectedView(), connected: false, desktopQueueAvailable: true, connectionError: error.message }
  timeline.renderMetadata()
  finishRead()
  await pending
  assert.deepEqual(toasts, [])
  assert.equal($('status').textContent, '文本发送')
  assert.equal($('reconnect').disabled, false)
})

test('unsupported live sync without a text queue still reports a connection failure', async () => {
  const { context, $ } = uiContext()
  const toasts = []
  const error = Object.assign(new Error('Unsupported desktop version'), {
    connectionErrorCode: 'desktop_version_unsupported',
  })
  const view = { ...connectedView(), connected: false, desktopQueueAvailable: false, connectionError: error.message }
  context.toast = text => toasts.push(text)
  context.api = async () => { throw error }
  const timeline = {
    abort: new AbortController(), meta: view, refreshActions: noop,
    refreshConnection: async () => {},
    renderMetadata: () => context.renderState(timeline.meta),
  }
  context.chatTimeline = timeline
  await context.reconnectChat()
  assert.deepEqual(toasts, [error.message])
  assert.equal($('status').textContent, '连接失败')
  assert.equal(context.desktopQueueUI.input.disabled, true)
})

test('missing debug port suppresses reconnect toast only after timeline verifies the text queue', async () => {
  for (const queueAvailable of [true, false]) {
    const { context, $ } = uiContext()
    const toasts = []
    const error = Object.assign(new Error('请通过高阁重启 Codex 后恢复完整连接。'), {
      connectionErrorCode: 'desktop_debug_not_enabled',
    })
    const view = {
      ...connectedView(), connected: false, desktopQueueAvailable: queueAvailable,
      connectionError: error.message, connectionErrorCode: error.connectionErrorCode,
    }
    context.toast = text => toasts.push(text)
    context.api = async () => { throw error }
    const timeline = {
      abort: new AbortController(), meta: view, refreshActions: noop,
      refreshConnection: async () => {},
      renderMetadata: () => context.renderState(timeline.meta),
    }
    context.chatTimeline = timeline
    context.renderState(view)
    await context.reconnectChat()
    assert.deepEqual(toasts, queueAvailable ? [] : [error.message])
    assert.equal($('status').textContent, queueAvailable ? '文本发送' : '连接失败')
    assert.equal($('notice-text').textContent, error.message)
    assert.equal($('reconnect').hidden, false)
  }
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
