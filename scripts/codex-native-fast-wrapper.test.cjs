const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const nativeDir = path.join(__dirname, '../src-tauri/src/third_party/codex-plus-plus')
const wrapper = ['codex_native_fast_managed.js', 'codex_native_fast_runtime.js']
  .map(file => fs.readFileSync(path.join(__dirname, '../src-tauri/src', file), 'utf8')).join('\n')
const nativeSource = ['native-fast-rspack.js', 'native-fast-unlock.js']
  .map(file => fs.readFileSync(path.join(nativeDir, file), 'utf8')).join('\n')

function browser({ started = false, owns = true } = {}) {
  const elements = [], events = new Map(), storage = new Map(), timers = new Map()
  let timer = 0, reloads = 0
  const document = {
    documentElement: started ? {} : null, readyState: started ? 'interactive' : 'loading', scripts: [],
    createElement(tag) {
      const node = { tagName: tag, children: [], parentNode: null,
        relList: { supports: () => true }, appendChild(child) {
          this.children.push(child); child.parentNode = this; elements.push(child); return child
        } }
      return node
    },
    appendChild(node) { this.documentElement = node; node.parentNode = this; return node },
    removeChild(node) { this.documentElement = null; node.parentNode = null },
    addEventListener(name, listener) { events.set(name, listener) },
    removeEventListener(name) { events.delete(name) },
  }
  const context = vm.createContext({ URL: class extends URL {
    static createObjectURL() { return 'blob:app://-/native-fast-fixture' }
  }, Blob, TextEncoder, console, setTimeout, clearTimeout, module: { exports: {} } })
  context.window = context
  context.document = document
  context.location = { href: 'app://-/index.html', protocol: 'app:', host: '-', reload() { reloads++ } }
  context.HTMLScriptElement = { supports: () => true }
  context.setTimeout = callback => { timers.set(++timer, callback); return timer }
  context.clearTimeout = id => timers.delete(id)
  context.sessionStorage = { getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
  context.__GAOGE_OWNS_NATIVE_FAST_HELPER__ = owns
  vm.runInContext(nativeSource + '\n' + wrapper, context)
  return { context, document, elements, events, timers, storage, get reloads() { return reloads },
    install: state => context.installCodexNativeFastRuntime(state) }
}

const prepared = () => ({ ok: true, version: 1,
  modules: [{ url: 'app://-/assets/app-initial-probe.js',
    patchedSource: 'window.__codexPlusNativeFastCompiled="v1";' }],
  diagnostics: { reason: 'modules-prepared', rewriters: { fast: 'patched' } } })

const enabled = { enabled: true, localApiConfigured: true }

test('new helper receives only backend flags and does not enable unknown or remote authentication', () => {
  const b = browser(), runtime = b.install(enabled), native = b.context.__codexPlusNativeFastUnlock
  assert.deepEqual(JSON.parse(JSON.stringify(b.context.__codexPlusSettings)), {
    enhancementsEnabled: true, codexAppNativeFastUnlock: true, nativeFastLocalApiConfigured: true,
  })
  assert.equal(native.runtime.allow('local', 'apikey'), true)
  assert.equal(native.runtime.allow('local', null), true)
  assert.equal(native.runtime.allow('remote', 'apikey'), false)
  assert.equal(native.runtime.allow('local', 'copilot'), false)
  assert.equal(runtime.status().ready, false)
  assert.equal(runtime.status().needsRestart, true)
  assert.equal(b.install({ enabled: true, localApiConfigured: false }), runtime)
  assert.equal(native.runtime.allow('local', null), false)
  runtime.dispose()
  assert.equal(native.runtime.allow('local', 'apikey'), false)
})

test('installPrepared arms the real upstream import map and only reports ready after module execution', () => {
  const b = browser(), runtime = b.install(enabled)
  assert.equal(runtime.installPrepared(prepared()).ok, true)
  const map = b.elements.find(node => node.type === 'importmap')
  assert.equal(JSON.parse(map.textContent).imports['app://-/assets/app-initial-probe.js'], 'blob:app://-/native-fast-fixture')
  assert.equal(b.document.documentElement, null, 'temporary HTML root must be removed before parsing')
  assert.equal(runtime.status().phase, 'armed')
  assert.equal(runtime.status().ready, false)
  b.context.__codexPlusNativeFastCompiled = 'v1'
  b.context.__codexPlusNativeFastPatchState = 'patched'
  assert.equal(runtime.status().phase, 'compiled')
  assert.equal(runtime.status().verified, true)
  const count = b.elements.length
  assert.equal(runtime.installPrepared(prepared()).alreadyCompiled, true)
  assert.equal(b.elements.length, count, 'compiled document is never mapped twice')
  b.install({ enabled: false })
  assert.equal(runtime.status().ready, false)
})

test('a split registration cannot accidentally fall back to a blob import map or claim success', () => {
  const b = browser(), runtime = b.install(enabled)
  const value = { ...prepared(), delivery: 'local-rspack' }
  assert.equal(runtime.installPrepared(value).diagnostics.reason, 'requires-local-rspack')
  assert.equal(runtime.status().verified, false)
  assert.equal(b.elements.length, 0)
  assert.equal(b.reloads, 0)
})

test('late document injection requires restart without modifying DOM or reloading', () => {
  const b = browser({ started: true }), runtime = b.install(enabled)
  const result = runtime.installPrepared(prepared())
  assert.equal(result.ok, false)
  assert.equal(result.diagnostics.reason, 'document-already-started')
  assert.equal(runtime.status().ready, false)
  assert.equal(runtime.status().needsRestart, true)
  assert.equal(b.elements.length, 0)
  assert.equal(b.reloads, 0)
})

test('module transport rejects remote, mixed, duplicate, malformed and oversized prepared bundles', () => {
  for (const url of ['https://example.com/assets/entry.js', 'app://other/assets/entry.js',
    'app://-/assets/entry.js?credential=x', 'app://-/assets/../index.js', 'file:///tmp/entry.js']) {
    const b = browser(), value = prepared()
    value.modules[0].url = url
    assert.equal(b.install(enabled).installPrepared(value).ok, false, url)
    assert.equal(b.elements.length, 0)
  }
  for (const mutate of [
    value => value.modules.push({ ...value.modules[0] }),
    value => { value.version = 0 },
    value => { value.diagnostics.rewriters.fast = 'incomplete-gates' },
    value => { value.modules[0].patchedSource = 'globalThis.someOtherModule = true;' },
    value => { value.modules[0].patchedSource = 'x'.repeat(27 * 1024 * 1024) },
    value => { value.modules.push({ url: 'app://-/assets/second.js', patchedSource: 'x'.repeat(25 * 1024 * 1024) });
      value.modules[0].patchedSource += 'x'.repeat(25 * 1024 * 1024) },
  ]) {
    const b = browser(), value = prepared()
    mutate(value)
    assert.equal(b.install(enabled).installPrepared(value).ok, false)
    assert.equal(b.elements.length, 0)
  }
})

test('preparation is single-flight, bounded, never certifies execution and rejects changed state', async () => {
  const b = browser({ started: true }), runtime = b.install(enabled)
  let resolve, reads = 0
  b.context.__codexPlusNativeFastUnlock.prepareDocumentModules = () => {
    reads++
    return new Promise(done => { resolve = done })
  }
  const first = runtime.prepare(), second = runtime.prepare()
  resolve({ ...prepared(), secret: 'not projected', modules: [{ ...prepared().modules[0], arbitrary: 'not projected' }] })
  const [a, c] = await Promise.all([first, second])
  assert.equal(a.ok, true)
  assert.equal(c.ok, true)
  assert.equal(reads, 1)
  assert.equal(a.secret, undefined)
  assert.equal(a.modules[0].arbitrary, undefined)
  assert.equal(runtime.status().phase, 'prepared')
  assert.equal(runtime.status().ready, false)
  const pending = runtime.prepare()
  runtime.update({ enabled: true, localApiConfigured: false })
  resolve(prepared())
  assert.equal((await pending).diagnostics.reason, 'state-changed')
  assert.equal(runtime.status().ready, false)
})

test('cold launch waits for the complete script list before choosing the split renderer', async () => {
  const b = browser(), runtime = b.install(enabled)
  let oldPlanner = 0, splitPlanner = 0
  b.context.__codexPlusNativeFastUnlock.prepareDocumentModules = () => { oldPlanner++; return prepared() }
  runtime.managed.prepare = () => { splitPlanner++; return prepared() }
  const entries = Array.from({ length: 24 }, (_, i) => ({ src: `app://-/assets/${i}.aa.js` }))
  b.document.scripts = entries.slice(0, 3)
  assert.equal((await runtime.prepare()).diagnostics.reason, 'document-loading')
  assert.equal(runtime.status().phase, 'preparing')
  assert.equal(runtime.status().ready, false)
  b.document.scripts = entries
  b.document.readyState = 'interactive'
  assert.equal((await runtime.prepare({ location: { href: 'about:blank' } })).diagnostics.reason, 'document-loading')
  assert.equal((await runtime.prepare()).ok, true)
  assert.equal(oldPlanner, 0)
  assert.equal(splitPlanner, 1)
  assert.equal(runtime.status().ready, false)
  assert.equal(b.reloads, 0)
})

test('existing CodexPlusPlus helper keeps its settings and original allow policy through update and dispose', async () => {
  const b = browser({ owns: false }), helper = b.context.__codexPlusNativeFastUnlock
  const settings = { enhancementsEnabled: false, codexAppNativeFastUnlock: false,
    nativeFastLocalApiConfigured: true, otherExtension: true }
  helper.runtime.update(settings)
  const originalAllow = helper.runtime.allow, originalStatus = helper.runtime.status
  const runtime = b.install({ enabled: true, localApiConfigured: false })
  assert.equal(b.context.__codexPlusSettings, settings)
  assert.equal(helper.runtime.allow('local', 'apikey'), true)
  assert.equal(helper.runtime.allow('local', null), false, 'external disabled null-auth policy must not be expanded')
  assert.equal(helper.runtime.allow('remote', 'apikey'), false)
  assert.equal(helper.runtime.status().enabled, true, 'our opted-in policy may prepare native modules')
  b.install({ enabled: false })
  assert.equal(helper.runtime.allow('local', 'apikey'), false)
  assert.equal(helper.runtime.status().enabled, false)
  assert.equal(settings.enhancementsEnabled, false)
  assert.equal(settings.otherExtension, true)
  runtime.dispose()
  assert.equal(helper.runtime.allow, originalAllow)
  assert.equal(helper.runtime.status, originalStatus)
  assert.equal(b.context.__codexPlusSettings, settings)
})

test('externally compiled native helper is reused without a second patch or settings changes', async () => {
  const b = browser({ owns: false }), helper = b.context.__codexPlusNativeFastUnlock
  const settings = { enhancementsEnabled: true, codexAppNativeFastUnlock: true, otherExtension: true }
  helper.runtime.update(settings)
  b.context.__codexPlusNativeFastCompiled = 'v1'
  b.context.__codexPlusNativeFastPatchState = 'patched'
  let calls = 0
  helper.prepareDocumentModules = async () => { calls++; throw Error('must not recompile') }
  const runtime = b.install(enabled)
  assert.equal((await runtime.prepare()).alreadyCompiled, true)
  assert.equal(runtime.status().ready, true)
  runtime.update({ enabled: false })
  assert.equal(helper.runtime.allow('local', 'apikey'), true, 'independent external setting remains effective')
  assert.equal(b.context.__codexPlusSettings, settings)
  runtime.dispose()
  assert.equal(settings.enhancementsEnabled, true)
  assert.equal(calls, 0)
})

const managedState = {
  enabled: true, localApiConfigured: true, scopeKey: '1'.repeat(64), provider: 'custom',
  models: ['group/fast-model'],
}
const allowed = { requirements: { allowLocal: true, featureRequirements: { fast_mode: true } } }
const blocked = { requirements: { featureRequirements: { fast_mode: false } } }

test('an older managed adapter is retired while the current version is reused', () => {
  const b = browser()
  const old = b.install(managedState)
  old.managed.revision = 1
  const next = b.install(managedState)
  assert.notEqual(next, old)
  assert.equal(old.disposed, true)
  assert.equal(next.managed.revision, 2)
  assert.equal(b.install(managedState), next)
})

test('split renderer defers to native requirements and only exposes Fast to the owned local API', async () => {
  const b = browser(), runtime = b.install(managedState), { managed } = runtime
  const yes = () => ({ fast: true, ultrafast: true })
  for (const auth of ['apiKey', 'apikey']) {
    const access = managed.access('local', auth, allowed, yes)
    assert.equal(access.fast, true)
    assert.equal(access.ultrafast, false)
    assert.equal(managed.access('remote', auth, allowed, yes), null)
  }
  for (const auth of [null, undefined, 'chatgpt', 'personalAccessToken', 'copilot', 'unknown', 'amazonBedrock']) {
    assert.equal(managed.access('local', auth, allowed, yes), null)
  }
  for (const policy of [undefined, null, {}, blocked, { requirements: 'unknown' },
    { requirements: { allowLocal: false } }, { requirements: { featureRequirements: { fast_mode: 'yes' } } }]) {
    assert.equal(managed.access('local', 'apikey', policy, yes), null)
  }
  for (const project of [null, () => ({}), () => ({ fast: false }), () => { throw Error('denied') }]) {
    assert.equal(managed.access('local', 'apikey', allowed, project), null)
  }
  for (const change of [{ enabled: false }, { localApiConfigured: false }, { provider: 'openai' },
    { models: [] }, { scopeKey: undefined }]) {
    runtime.update({ ...managedState, ...change })
    assert.equal(managed.access('local', 'apikey', allowed, yes), null)
  }
  runtime.update(managedState)
  runtime.dispose()
  assert.equal(managed.access('local', 'apikey', allowed, yes), null)
})

test('managed requirements use the original identity and discard stale or failed reads before caching', async () => {
  const b = browser(), runtime = b.install(managedState), { managed } = runtime
  const writes = [], scope = { query: { setData: (...args) => writes.push(args) } }
  let reads = 0
  const run = (auth = 'apikey', read = async () => allowed, readAuth = async () => auth) => managed.request(
    scope, 'local', auth, { b: 'requirements', async G(...args) { reads++; return read(...args) } },
    () => ({ fast: true }), readAuth)
  for (const auth of [null, 'chatgpt', 'copilot', 'other']) {
    assert.equal(await run(auth), null)
  }
  assert.equal(reads, 0)
  assert.equal((await run()).fast, true)
  assert.equal(writes[0][0], 'requirements')
  assert.equal(writes[0][1].authMethod, 'apikey')
  assert.equal(writes[0][1].hostId, 'local')
  assert.equal(writes[0][2], allowed)
  assert.equal(await run('apikey', async () => blocked), null)
  assert.equal(await run('apikey', async () => { throw Error('unavailable') }), null)
  assert.equal(await run('apikey', undefined, async () => 'chatgpt'), null)
  assert.equal(await run('apikey', async () => {
    runtime.update({ ...managedState, scopeKey: '2'.repeat(64) })
    runtime.update(managedState)
    return allowed
  }), null)
  assert.equal(writes.length, 1)
})

function localProvider() {
  const b = browser(), runtime = b.install(managedState)
  const model = 'group/fast-model'
  const response = { data: [{ id: model, serviceTiers: [{ id: 'priority' }] }], nextCursor: null }
  const settings = { auth: 'apiKey', model, host: 'local', provider: 'custom', copilot: false,
    config: { model, model_provider: 'custom', service_tier: 'default' },
    policy: allowed, list: () => response, response }
  const calls = []
  const client = { async sendRequest(method, params) {
    calls.push(method)
    if (method === 'config/read') return { config: settings.config }
    if (method === 'configRequirements/read') return settings.policy
    if (method === 'model/list') return settings.list(params)
    throw Error('unexpected operation')
  } }
  const manager = { requestClient: client, getHostId: () => settings.host,
    getThreadModelProvider: () => settings.provider, getConversation: () => ({ latestModel: settings.model }),
    getAccount: async () => ({ account: { type: settings.auth } }) }
  const inference = { isUsingCopilotInference: async () => settings.copilot }
  const queued = (options, host = 'local') => runtime.managed.queued(
    manager, inference, 'thread', host, options, options ? settings.auth : undefined)
  return { queued, settings, calls, runtime }
}

test('managed queue honors an explicit choice, including Standard, and checks paginated model declarations', async () => {
  const { queued, settings, calls } = localProvider()
  assert.equal(await queued(), null)
  assert.equal(await queued({ serviceTier: null }), null)
  assert.equal(await queued({ serviceTier: 'ultrafast' }), null)
  assert.equal(await queued({ serviceTier: 'priority' }), 'priority')
  settings.config.service_tier = 'priority'
  assert.equal(await queued({ serviceTier: 'default' }), null)
  assert.equal(await queued(), 'priority')
  settings.list = ({ cursor }) => cursor === null ? { data: [], nextCursor: 'second-page' } : settings.response
  assert.equal(await queued({ serviceTier: 'fast' }), 'fast')
  assert.deepEqual(calls.slice(-2), ['model/list', 'model/list'])
  assert.ok(calls.every(call => ['config/read', 'model/list', 'configRequirements/read'].includes(call)))
})

test('managed Fast reads either catalog format without overriding a native denial or Standard', async () => {
  const { queued, settings } = localProvider()
  for (const [declaration, supported] of [
    [{ service_tiers: [null, { id: 'priority' }] }, true],
    [{ additional_speed_tiers: ['fast'] }, true],
    [{ additionalSpeedTiers: ['fast'] }, true],
    [{ serviceTiers: [], service_tiers: ['fast'] }, false],
    [{ serviceTiers: null, additional_speed_tiers: ['fast'] }, false],
    [{ service_tiers: ['ultrafast'] }, false],
  ]) {
    settings.list = () => ({ data: [{ model: settings.model, ...declaration }] })
    assert.equal(await queued({ serviceTier: 'priority' }), supported ? 'priority' : null)
    assert.equal(await queued({ serviceTier: 'default' }), null)
  }
})

test('managed queue rejects unconfirmed models, invalid policies, remote threads and any identity drift', async () => {
  const { queued, settings, calls } = localProvider()
  const selected = { serviceTier: 'priority' }
  for (const auth of [null, undefined, 'chatgpt', 'personalAccessToken', 'amazonBedrock', 'copilot', 'unknown']) {
    settings.auth = auth
    assert.equal(await queued(selected), null)
    assert.equal(await queued(), null)
  }
  settings.auth = 'apiKey'
  settings.copilot = true
  assert.equal(await queued(selected), null)
  settings.copilot = false
  assert.equal(await queued(selected, 'remote'), null)
  settings.host = 'remote'
  assert.equal(await queued(selected), null)
  settings.host = 'local'
  settings.provider = 'openai'
  assert.equal(await queued(selected), null)
  assert.equal(calls.length, 0)
  settings.provider = 'custom'
  assert.equal(await queued({ ...selected, model: 'unknown' }), null)
  assert.equal(await queued({ ...selected, collaborationMode: { settings: { model: 'fast-model' } } }), null)
  for (const policy of [blocked, {}, { requirements: { allowLocal: false } }]) {
    settings.policy = policy
    assert.equal(await queued(selected), null)
  }
  settings.policy = allowed
  for (const list of [() => ({}), () => ({ data: [] }), () => { throw Error('denied') },
    () => ({ data: [], nextCursor: 'loop' }), () => ({ data: [...settings.response.data, ...settings.response.data] }),
    () => ({ data: [{ id: settings.model, serviceTiers: [] }] }),
    () => ({ data: [{ id: settings.model, hidden: true, serviceTiers: [{ id: 'priority' }] }] })]) {
    settings.list = list
    assert.equal(await queued(selected), null)
  }
  for (const change of [
    ({ settings }) => { settings.auth = 'chatgpt' },
    ({ settings }) => { settings.copilot = true },
    ({ settings }) => { settings.model = 'other/model' },
    ({ settings }) => { settings.provider = 'other' },
    ({ runtime }) => runtime.update({ ...managedState, models: [] }),
    ({ runtime }) => runtime.update({ ...managedState, scopeKey: '3'.repeat(64) }),
    ({ runtime }) => runtime.dispose(),
  ]) {
    const env = localProvider()
    env.settings.list = () => { change(env); return env.settings.response }
    assert.equal(await env.queued(selected), null)
  }
})

test('split graph requires a unique same-origin renderer and never prepares a missing loader', async () => {
  const b = browser(), runtime = b.install(managedState)
  const scripts = Array.from({ length: 24 }, (_, i) => ({ src: 'app://-/assets/' + i + '.aabc.js' }))
  scripts.push({ src: 'https://example.test/assets/34.abc.js' })
  let reads = 0
  const options = { document: { scripts }, fetchText: async url => {
    assert.ok(url.startsWith('app://-/assets/'))
    reads++
    return '/* no runtime */'
  } }
  assert.equal((await runtime.prepare(options)).diagnostics.reason, 'missing-rspack-runtime')
  assert.equal(reads, 24)
  scripts.push(scripts[0])
  assert.equal((await runtime.prepare(options)).diagnostics.reason, 'unsupported-rspack-entries')
  assert.equal(reads, 24)
  assert.equal(runtime.status().ready, false)
})
