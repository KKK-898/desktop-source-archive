import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { harness, router } from './codex-account-route-harness.mjs'
import { extractProviderReasoningLevels, listedReasoningLevels } from '../src/provider-reasoning-levels.ts'
import { refreshAggregateGroupRuntime } from '../src/aggregate-login-runtime.ts'
import { webcrypto } from 'node:crypto'

const sourceText = readFileSync(new URL('../src/components/新版主题.vue', import.meta.url), 'utf8')
const source = ts.createSourceFile('model-policy.ts', sourceText.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1], ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const subject = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'resolveCodexModelSelection')
assert.ok(subject, 'Use the production model preflight, not a test implementation')
const compiled = ts.transpileModule(subject.getText(source) + '\nglobalThis.resolveSelection = resolveCodexModelSelection;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

test('each login model preflight explicitly refreshes instead of trusting a cached catalog', async () => {
  const requests = []
  const context = vm.createContext({
    modelDiscoveryGeneration: 0, selectedToolGroupId: () => 3, listedReasoningLevels,
    fetchCodexModelList: async (key, options) => { requests.push({key, options}); return {models: ['vendor-model-live'], fallback: false,
      modelReasoningLevels: {'vendor-model-live': [], removed: ['max']}} },
    extractCodexConversationModelNames: value => value.models,
    CODEX_FALLBACK_MODELS: ['legacy-model'], CODEX_MODEL_SELECTION_ORIGIN_STORAGE_KEY: 'origin',
    codexRouterForm: { value: { model: 'legacy-model' } },
    codexModelSelectionMode: { value: 'upstream' },
    localStorage: { getItem: () => 'automatic' },
    normalizeCodexModelSelectionOrigin: value => value,
    selectCodexConversationModel: models => models[0],
    currentCodexBaseUrl: () => 'https://relay.test/v1', persistCodexRouterForm: () => {},
  })
  vm.runInContext(compiled, context)
  const options = {groupId: 3, apiKeyId: 11}
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await context.resolveSelection('user-key', options)
    assert.equal(result.model, 'vendor-model-live')
    assert.equal(result.fallback, false)
    assert.deepEqual(result.modelReasoningLevels, {'vendor-model-live': []})
  }
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.key, 'user-key')
    assert.equal(request.options.force, true)
    assert.equal(request.options.groupId, 3)
    assert.equal(request.options.apiKeyId, 11)
  }
  assert.deepEqual(options, {groupId: 3, apiKeyId: 11}, 'Do not mutate caller options')
})

for (const page of ['已有账号加油', '无账号登录']) {
  test(page + ' displays the native policy catalog and keeps policy failure warning', async () => {
    const warning = '模型支持配置暂不可用，已保留上次成功的模型支持配置。'
    const h = harness({ fuel: true, page, api: {
      configureCodex: async () => ({
        router: router(true), codexLaunched: true, model: 'vendor-model-live',
        modelCatalogSource: 'upstream', modelCatalogModels: ['vendor-model-live'],
        modelCatalogWarning: warning, desktopModelSupportEnabled: true,
      }),
    } })
    h.state.codexModelOptions.value = ['removed-model']
    h.state.resolveCodexModelSelection = async () => ({
      model: 'legacy-model', mode: 'upstream', source: 'fallback',
      supportedModels: ['legacy-model'], warning: '暂未读取到上游模型目录，已使用四个默认模型。',
    })
    await h.connectToolForActivePage()
    assert.equal(h.state.toolErrors.value.codex, '')
    assert.deepEqual(Array.from(h.state.codexModelOptions.value), ['vendor-model-live'])
    assert.equal(h.state.codexRouterForm.value.model, 'vendor-model-live')
    assert.equal(h.state.codexModelCatalogSource.value, 'upstream')
    assert.match(h.state.loginModelsNotice.value, /按服务端模型支持配置写入 1 个模型/)
    const diagnostics = h.codexLoginDiagnostics.value.messages.join(' ')
    assert.match(diagnostics, /保留上次成功/)
    assert.doesNotMatch(diagnostics, /四个默认模型|removed-model|legacy-model/)
    assert.equal(h.state.toolWarnings.value.codex, '')
    h.stopCodexUltraStatusCheck()
  })
}

test('disabled policy retains the existing upstream-fallback explanation', async () => {
  const h = harness({fuel: true, page: '无账号登录', api: {
    configureCodex: async () => ({router: router(true), codexLaunched: true, desktopModelSupportEnabled: false}),
  }})
  h.state.resolveCodexModelSelection = async () => ({
    model: 'legacy-model', mode: 'upstream', supportedModels: ['legacy-model'], warning: '原有上游读取失败提示。',
  })
  await h.connectToolForActivePage()
  assert.match(h.codexLoginDiagnostics.value.messages.join(' '), /原有上游读取失败提示/)
  assert.equal(h.state.toolWarnings.value.codex, '')
  h.stopCodexUltraStatusCheck()
})

test('restart presents remote-policy fallback warnings rather than claiming an unconditional refresh', async () => {
  const warning = '模型支持配置暂不可用，已保留上次成功的模型支持配置。'
  const h = harness({api: {restartCodex: async () => ({codexLaunched: true, warnings: [warning]})}})
  await h.restartCodexForActivePage()
  assert.equal(h.state.toolErrors.value.codex, '')
  assert.match(h.state.toolWarnings.value.codex, /保留上次成功/)
  assert.equal(h.state.toolNotices.value.codex, '')
  h.stopCodexUltraStatusCheck()
})

const listingNames = ['requestCodexModelList', 'requestAggregateCodexModelList', 'applyCodexModelList']
const listingDeclarations = source.statements.filter(node => ts.isFunctionDeclaration(node) && listingNames.includes(node.name?.text))
assert.equal(listingDeclarations.length, listingNames.length)
const listingCode = ts.transpileModule(listingDeclarations.map(node => node.getText(source)).join('\n') + '\nglobalThis.listingSubjects = {requestCodexModelList, requestAggregateCodexModelList, applyCodexModelList};', {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText
function listingHarness(response) {
  const calls = []
  let fallbacks = 0
  const context = vm.createContext({
    window: {gaogeDesktop: {fetchCodexModels: async request => {calls.push(request); if (response instanceof Error) throw response; return response}}},
    getCurrentApiBaseUrl: () => 'https://control.test/custom/api/v1',
    currentCodexBaseUrl: () => 'https://relay.test/v1',
    extractCodexConversationModelNames: value => value.models,
    CODEX_FALLBACK_MODELS: ['legacy-model'],
    codexFallbackModelResult: () => {fallbacks++; return {models:['legacy-model'], fallback:true}},
    reportPageError: () => {},
    codexModelOptions: {value: []}, codexModelCatalogSource: {value:'fallback'},
    loginModelsNotice: {value:''}, loginModelsError: {value:''},
  })
  vm.runInContext(listingCode, context)
  return {context, calls, subjects:context.listingSubjects, fallbacks:() => fallbacks}
}

test('ordinary model refresh opts into native policy while aggregate discovery remains unchanged', async () => {
  const modelReasoningLevels = {'vendor/new-primary': ['low', 'high']}
  const h = listingHarness({models:['vendor/new-primary'], modelReasoningLevels, fallback:false})
  assert.deepEqual((await h.subjects.requestCodexModelList('ordinary-key')).modelReasoningLevels, modelReasoningLevels)
  assert.deepEqual((await h.subjects.requestAggregateCodexModelList({key:'aggregate-key'}, {name:'fixture',defaultModels:[]})).modelReasoningLevels, modelReasoningLevels)
  assert.equal(h.calls[0].applyDesktopModelSupport,true)
  assert.equal(h.calls[0].baseUrl,'https://relay.test/v1')
  assert.equal(h.calls[0].modelPolicyApiBaseUrl,'https://control.test/custom/api/v1')
  assert.equal(h.calls[1].applyDesktopModelSupport,undefined)
  assert.equal(h.calls[1].modelPolicyApiBaseUrl,undefined)
  assert.equal(h.calls[1].apiKey,'aggregate-key')
})

test('policy refresh failure propagates instead of displaying unrestricted fallback models', async () => {
  const failure = new Error('CODEX_MODEL_SUPPORT_UNAVAILABLE: no verified cache')
  const h = listingHarness(failure)
  await assert.rejects(h.subjects.requestCodexModelList('key'),/CODEX_MODEL_SUPPORT_UNAVAILABLE/)
  assert.equal(h.fallbacks(),0)
})

test('ordinary legacy upstream failure preserves its explicit compatibility fallback', async () => {
  const h = listingHarness(new Error('upstream network error'))
  const result = await h.subjects.requestCodexModelList('key')
  assert.equal(result.fallback,true)
  assert.equal(h.fallbacks(),1)
})

test('model list keeps native cached-policy warning visible', async () => {
  const warning='已保留当前服务器上次成功的模型支持策略，未回退全量模型。'
  const h = listingHarness({models:['vendor/new-primary'],fallback:false,message:warning})
  const result=await h.subjects.requestCodexModelList('key')
  h.subjects.applyCodexModelList(result)
  assert.deepEqual(Array.from(h.context.codexModelOptions.value),['vendor/new-primary'])
  assert.match(h.context.loginModelsNotice.value,/保留当前服务器上次成功/)
  assert.equal(h.context.loginModelsError.value,'')
})

for (const page of ['已有账号加油', '无账号登录']) {
  test(page + ' sends the selected control API independently from the relay endpoint', async () => {
    const h = harness({fuel:true, page})
    h.state.getCurrentApiBaseUrl = () => 'https://control.test/custom/api/v1'
    h.state.resolveCodexModelSelection = async () => ({
      model: 'vendor/id', mode: 'upstream', source: 'upstream', supportedModels: ['vendor/id'],
      modelReasoningLevels: {'vendor/id': []},
    })
    await h.connectToolForActivePage()
    assert.equal(h.state.toolErrors.value.codex,'')
    const writes = h.calls.filter(([kind]) => kind === 'configure')
    assert.equal(writes.length,1)
    assert.equal(writes[0][1].baseUrl,'https://relay.test/v1')
    assert.equal(writes[0][1].modelPolicyApiBaseUrl,'https://control.test/custom/api/v1')
    assert.deepEqual(writes[0][1].modelReasoningLevels, {'vendor/id': []})
    h.stopCodexUltraStatusCheck()
  })
}

test('restart sends the selected control and relay addresses as an explicit pair', async () => {
  const requests=[]
  const h=harness({api:{restartCodex:async request=>{requests.push(request);return {codexLaunched:true}}}})
  h.state.getCurrentApiBaseUrl=()=> 'https://control.test/custom/api/v1'
  await h.restartCodexForActivePage()
  assert.equal(h.state.toolErrors.value.codex,'')
  assert.equal(requests.length,1)
  assert.equal(requests[0].modelPolicyApiBaseUrl,'https://control.test/custom/api/v1')
  assert.equal(requests[0].relayBaseUrl,'https://relay.test/v1')
  h.stopCodexUltraStatusCheck()
})

test('Claude model discovery keeps explicit route capabilities and Fable point releases', () => {
  const names = ['modelListEntries', 'modelListEntryName', 'extractClaudeOneMillionCapabilities',
    'normalizeClaudeModelName', 'uniqueClaudeModels', 'isClaudeFableModel',
    'findClaudeModelByKeyword', 'getClaudeRoleModels']
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
  assert.equal(functions.length, names.length)
  const code = ts.transpileModule(functions.map(node => node.getText(source)).join('\n'), {
    compilerOptions: {target: ts.ScriptTarget.ES2022},
  }).outputText
  const context = vm.createContext({ CLAUDE_FABLE_MODEL: 'claude-fable-5', CLAUDE_LEGACY_FABLE_MODEL: 'claude-opus-fable-5' })
  vm.runInContext(code, context)
  const ids = context.uniqueClaudeModels(['claude-fable-5', 'claude-opus-fable-5 [1M]', 'anthropic/claude-fable-5.2'])
  assert.deepEqual(Array.from(ids), ['claude-fable-5[1m]', 'anthropic/claude-fable-5.2'])
  assert.equal(context.getClaudeRoleModels(ids[1], ids).fableModel, ids[1])
  const capabilities = context.extractClaudeOneMillionCapabilities({data: [
    {id: ids[1], context_window: 200000, supports1m: true},
    {id: 'gateway-model', max_input_tokens: 1000000},
    {id: 'flag-only', supports1m: false},
    {id: 'no-declaration'},
  ]})
  assert.deepEqual({...capabilities}, {[ids[1]]: false, 'gateway-model': true, 'flag-only': false})
})

function modelFunctions(names, globals) {
  const methods = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
  assert.equal(methods.length, names.length)
  const compiled = ts.transpileModule(methods.map(method => method.getText(source)).join('\n'), {
    compilerOptions: {target: ts.ScriptTarget.ES2022},
  }).outputText
  const context = vm.createContext(globals)
  vm.runInContext(compiled, context)
  return context
}

test('aggregate group discovery reads each group key and preserves fallback and strict failure handling', async () => {
  const requests = []
  let failure = false
  const results = {value: {}}
  const ctx = modelFunctions(['refreshAggregateGroupModels', 'aggregateGroupTool', 'requestMappedProviderModelList',
    'requestAggregateCodexModelList', 'codexFallbackModelResult'], {
    window: {gaogeDesktop: {fetchCodexModels: async request => {
      requests.push(request)
      if (failure) return {models: ['native-fallback'], fallback: true, message: 'group upstream unavailable'}
      return {models: ['openai/shared'], modelReasoningLevels: {'openai/shared': request.apiKey === 'openai' ? [] : ['high']}}
    }}},
    aggregateGroupStateKey: (provider, group) => `${provider}:${group}`, aggregateGroupRefreshes: new Map(),
    aggregateGroupLoading: {value:{}}, aggregateGroupModelResults: results, refreshAggregateGroupRuntime,
    ensureAggregateApiKey: async provider => ({key:provider}), currentCodexBaseUrl: () => 'https://relay.test/v1',
    getApiKeyErrorMessage: String, getModelListErrorMessage: String, reportPageError: () => {},
    extractCodexConversationModelNames: dto => dto.models, CODEX_FALLBACK_MODELS:['ordinary-fallback'],
  })
  const providers = [{id:'openai'}, {id:'kimi'}, {id:'deepseek'}, {id:'grok', defaultModels:['grok-fallback']}]
  const refresh = provider => ctx.refreshAggregateGroupModels({...provider, name:provider.id, tool:'codex'}, {id:7, platform:'openai', name:'fixture'})
  for (const provider of providers) {
    await refresh(provider)
    const result = results.value[`${provider.id}:7`]
    assert.deepEqual(Array.from(result.models), ['openai/shared'])
    assert.deepEqual(result.modelReasoningLevels, {'openai/shared': provider.id === 'openai' ? [] : ['high']})
    assert.deepEqual({...requests.at(-1)}, {apiKey:provider.id, baseUrl:'https://relay.test/v1'})
  }
  failure = true
  for (const provider of providers) {
    await refresh(provider)
    const result = results.value[`${provider.id}:7`]
    if (provider.id === 'openai' || provider.id === 'grok') {
      assert.equal(result.fallback, true)
      assert.deepEqual(Array.from(result.models), provider.defaultModels || ['ordinary-fallback'])
    } else {
      assert.deepEqual(Array.from(result.models), [])
      assert.match(result.modelError, /group upstream unavailable/)
    }
    assert.equal(result.modelReasoningLevels, undefined)
  }
})

test('Claude listing attaches declarations to the exact normalized group IDs on both discovery paths', async () => {
  const catalog = {
    models: ['claude-opus-fable-5 [1M]', 'name', 'name[1m]', 'preferred [1M]', 'preferred[1m]', 'anthropic/claude-15'],
    modelReasoningLevels: {'claude-opus-fable-5 [1M]':['low'], name:['high'],
      'preferred [1M]':['ultra'], 'preferred[1m]':[], 'anthropic/claude-15':['medium']},
  }
  const ctx = modelFunctions(['normalizeClaudeListing', 'uniqueClaudeModels', 'normalizeClaudeModelName',
    'requestClaudeModelList', 'requestMappedProviderModelList'], {
    window: {gaogeDesktop: {fetchClaudeModels: async () => catalog}}, currentClaudeBaseUrl: () => 'https://relay.test',
    CLAUDE_FABLE_MODEL:'claude-fable-5', CLAUDE_LEGACY_FABLE_MODEL:'claude-opus-fable-5',
  })
  for (const result of [await ctx.requestClaudeModelList('key'),
    await ctx.requestMappedProviderModelList({name:'fixture'}, {name:'fixture'}, 'claude', {key:'key'})]) {
    assert.deepEqual(Array.from(result.models), ['claude-fable-5[1m]', 'name[1m]', 'preferred[1m]', 'anthropic/claude-15'])
    assert.deepEqual(JSON.parse(JSON.stringify(result.modelReasoningLevels)), {
      'claude-fable-5[1m]':['low'], 'preferred[1m]':[], 'anthropic/claude-15':['medium'],
    })
  }
})

test('browser discovery only passes the first valid declaration per exact listed ID through login', async () => {
  const payload = {data: [
    {id: 'names-only'}, 'legacy-model',
    {id: 'limited', supported_reasoning_levels: ['future'], reasoning_efforts: 'HIGH|x-high medium,high'},
    {id: 'limited', reasoning_efforts: ['ultra']},
    {id: '__proto__', supportedReasoningEfforts: [], reasoning_levels: ['ultra']},
    {id: 'constructor', reasoning: {supported_levels: [{reasoningEffort: 'minimal'}, {value: 'extra_high'}]}},
    {id: 'invalid', capabilities: {supports: {reasoning_effort: true}}},
    {id: 'image-omitted', reasoning_levels: ['ultra']},
  ]}
  const ctx = modelFunctions(['fetchCodexModelsWithBrowser', 'modelListEntries', 'modelListEntryName', 'extractModelNames',
    'extractCodexConversationModelNames', 'resolveCodexModelSelection'], {
    fetch: async () => Response.json(payload), filterCodexConversationModels: list => list.filter(id => id !== 'image-omitted'),
    currentCodexBaseUrl: () => 'https://provider.example.invalid/v1', extractProviderReasoningLevels, listedReasoningLevels,
    selectedToolGroupId: () => 5, modelDiscoveryGeneration: 0, codexRouterForm: {value:{}}, codexModelSelectionMode: {value:''},
    CODEX_MODEL_SELECTION_ORIGIN_STORAGE_KEY: 'origin', localStorage: {getItem: () => null},
    normalizeCodexModelSelectionOrigin: () => 'automatic', selectCodexConversationModel: models => models[0],
    persistCodexRouterForm: () => {},
  })
  ctx.fetchCodexModelList = key => ctx.fetchCodexModelsWithBrowser(key)
  const result = await ctx.resolveCodexModelSelection('fixture', {groupId: 5})
  assert.deepEqual(result.modelReasoningLevels, {limited: ['medium','high','xhigh'], ['__proto__']: [], constructor: ['minimal','xhigh']})
  assert.equal(extractProviderReasoningLevels([{id:'named', reasoning_efforts:'unknown'}], item => item.id), undefined)
})

test('the same group and key ID cannot reuse a catalog across different credentials, endpoints or account sessions', async () => {
  let endpoint = 'https://provider.example.invalid/Case'
  const releases = new Map()
  let reads = 0
  const ctx = modelFunctions(['fetchCodexModelList','cloneModelListResult'], {
    getCurrentApiBaseUrl: () => 'https://control.example.invalid', currentCodexBaseUrl: () => endpoint,
    modelDiscoveryGeneration: 0, listedReasoningLevels, crypto: webcrypto, TextEncoder, codexModelListCache: new Map(),
    codexModelListRequests: new Map(), CODEX_MODEL_CACHE_TTL_MS: 20000, CODEX_MODEL_FALLBACK_CACHE_TTL_MS: 5000,
    requestCodexModelList: async key => {
      const url = endpoint
      reads++
      if (key === 'pending') await new Promise(resolve => releases.set(key, resolve))
      return {models:['same'], baseUrl:url, modelReasoningLevels:{same: key === 'a' ? [] : ['medium']}}
    },
  })
  const read = key => ctx.fetchCodexModelList(key, {groupId:4, apiKeyId:8})
  await read('a')
  assert.equal((await read('a')).cached, true)
  assert.deepEqual((await read('b')).modelReasoningLevels, {same:['medium']})
  assert.equal(reads, 2)
  endpoint = 'https://provider.example.invalid/case'
  assert.equal((await read('a')).cached, false)
  const pending = read('pending')
  while (!releases.has('pending')) await new Promise(resolve => setImmediate(resolve))
  ctx.modelDiscoveryGeneration++
  ctx.codexModelListCache.clear()
  releases.get('pending')()
  await pending
  assert.equal(ctx.codexModelListCache.size, 0)
  assert.equal((await read('a')).cached, false)
})
