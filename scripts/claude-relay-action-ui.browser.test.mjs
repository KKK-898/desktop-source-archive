import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileTemplate, parse } from '@vue/compiler-sfc'
import { chromium } from 'playwright'
import ts from 'typescript'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const component = await readFile(new URL('../src/components/新版主题.vue', import.meta.url), 'utf8')
const { descriptor } = parse(component)
const source = ts.createSourceFile('ClaudeAction.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true)

// Render the entire production action card so an extra Claude action would fail the count.
function fragment(pattern) {
  const matches = [...descriptor.template.content.matchAll(pattern)]
  assert.equal(matches.length, 1, `Expected exactly one production fragment for ${pattern}`)
  return matches[0][0]
}
const template = compileTemplate({
  filename: 'ClaudeAction.vue', id: 'claude-action',
  source: [
    fragment(/<div class="new-theme-login-status">[\s\S]*?<\/div>/g),
    fragment(/<button\b[^>]*@click="refreshLoginModels"[^>]*>[\s\S]*?<\/button>/g),
    fragment(/<article class="new-theme-login-action-card">[\s\S]*?<\/article>/g),
    fragment(/<div v-if="confirmDialog.open"[\s\S]*?<\/section>\s*<\/div>/g),
  ].join('\n'),
})
assert.deepEqual(template.errors, [])
const names = [
  'activeTool', 'activeCodexLoginMode', 'claudeRelayStatus', 'isClaudeRelayChecking',
  'claudeRelayCheckGeneration', 'claudeRelay', 'claudeRelayNeedsRetry', 'isToolConnecting',
  'isToolGroupSyncing', 'isCodexFuelPackOpening', 'toolErrors', 'toolNotices', 'isActiveToolConfigured',
  'loginActionButtonText', 'loginActionLabel', 'isLoginActionBusy', 'isLoginStartDisabled',
  'refreshClaudeRelayStatus', 'refreshLoginModels', 'closeClaudeRelayFromLoginPage',
  'connectToolForActivePage', 'confirmResolve', 'confirmDialog', 'confirmAction', 'closeConfirmDialog',
  'showManualOpenNotice',
]
const definitions = new Map()
for (const node of source.statements) {
  if (ts.isFunctionDeclaration(node) && node.name) definitions.set(node.name.text, node.getText(source))
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) definitions.set(declaration.name.getText(source), node.getText(source))
  }
}
const methods = names.map(name => {
  assert.ok(definitions.has(name), `Missing production declaration ${name}`)
  return definitions.get(name)
}).join('\n')
const setup = ts.transpileModule(methods, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
const side = (route, managed = false) => ({ route, managed, groupId: route === 'current' ? 7 : null })
const status = (code, desktop) => ({ code, desktop, sameCredential: true })
const managed = side('current', true), none = side('none'), other = side('other')

test('Claude login and exit share one production action and re-read local ownership', async t => {
  const entry = `
    import { computed, createApp, nextTick, onMounted, ref } from 'vue'
    import { RefreshCcw, Play, X } from 'lucide-vue-next'
    import { describeClaudeRelay } from '/src/claude-relay-state.ts'
    ${template.code}
    const activePage = ref('使用 Claude'), selectedGroup = ref({claude: 7}), authToken = ref('')
    const isCodexLoginActionClose = ref(false), selectedLoginModel = ref('自动匹配')
    const claudeRelayRoutes = () => ({baseUrl:'https://relay.example.invalid',knownBaseUrls:[]})
    const stripSensitiveErrorText = String
    const fixture = window.fixture
    const connectTool = async tool => fixture.calls.push('login:' + tool)
    const refreshClaudeModels = async () => fixture.calls.push('refresh-models')
    window.gaogeDesktop = {
      getClaudeRelayStatus: async () => {
        fixture.calls.push('read')
        const next = fixture.steps.shift()
        if (next === 'error') throw Error('mock read failed')
        if (next) fixture.current = next
        return structuredClone(fixture.current)
      },
      disableClaudeRelay: async () => {
        fixture.calls.push('exit')
        const {code,desktop} = fixture.current
        const clear = entry => entry.managed ? {route:'none',managed:false} : entry
        fixture.current = {code:clear(code),desktop:clear(desktop),sameCredential:false}
        return {codeDisabled:code.managed, desktopDisabled:desktop.managed, needsRestart:false}
      }
    }
    ${setup}
    const currentLoginPanel = computed(() => ({provider:'Claude',status:claudeRelay.value.label}))
    createApp({ components:{RefreshCcw,Play,X}, render, setup() {
      onMounted(async () => { await refreshClaudeRelayStatus(); fixture.ready = true })
      return {${names.join(',')}, currentLoginPanel, isCodexLoginActionClose,
        selectedLoginGroup:'测试分组', selectedLoginModel, isCurrentModelLoading:false}
    } }).mount('#app')`
  const bundle = await build({
    root, configFile: false, envDir: false, logLevel: 'error',
    plugins: [{ name: 'claude-action-fixture', resolveId(id) { if (id === 'virtual:claude-action') return '\0claude-action' },
      load(id) { if (id === '\0claude-action') return entry } }],
    build: { write: false, rollupOptions: { input: 'virtual:claude-action' } },
  })
  const js = bundle.output.find(file => file.isEntry).code
  let browser
  try { browser = await chromium.launch() } catch (error) {
    if (!String(error).includes("Executable doesn't exist")) throw error
    browser = await chromium.launch({ channel: 'chrome' })
  }
  t.after(() => browser.close())
  async function open(sub, steps) {
    const page = await browser.newPage()
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    sub.after(async () => { await page.close(); assert.deepEqual(pageErrors, []) })
    page.setDefaultTimeout(5000)
    await page.addInitScript(steps => { window.fixture = { calls: [], steps } }, steps)
    await page.route('**/*', route => {
      switch (route.request().url()) {
        case 'http://claude-action.test/':
          return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><div id="app"></div><script type="module" src="/panel.js"></script>' })
        case 'http://claude-action.test/panel.js': return route.fulfill({ contentType: 'application/javascript', body: js })
        default: return route.abort()
      }
    })
    await page.goto('http://claude-action.test/')
    await page.waitForFunction(() => window.fixture.ready)
    const action = page.locator('.new-theme-login-action-card button')
    assert.equal(await action.count(), 1)
    return { page, action, calls: () => page.evaluate(() => window.fixture.calls) }
  }
  for (const [title, initial, text, label] of [
    ['unconfigured', status(none, none), '开始登录', '未写入中转配置'],
    ['only external', status(other, other), '开始登录', '检测到其他线路'],
    ['managed', status(managed, managed), '退出中转', '双端已匹配当前分组'],
    ['managed plus external', status(managed, other), '退出中转', '检测到其他线路'],
  ]) {
    await t.test(title, async sub => {
      const { page, action, calls } = await open(sub, [initial])
      assert.equal((await action.innerText()).trim(), text)
      assert.equal(await page.locator('.new-theme-login-status').innerText(), label)
      assert.equal(await action.isEnabled(), true)
      if (text === '开始登录') {
        await action.click()
        assert.deepEqual(await calls(), ['read', 'login:claude'])
        return
      }
      await action.click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      assert.deepEqual(await calls(), ['read'])
      assert.equal((await action.innerText()).trim(), '退出中转')
      await action.click()
      await dialog.getByRole('button', { name: '退出中转', exact: true }).click()
      await dialog.getByRole('button', { name: '我知道了' }).click()
      await action.filter({ hasText: '开始登录' }).waitFor()
      assert.equal(await action.count(), 1)
      assert.equal(await page.locator('.new-theme-login-status').innerText(), initial.desktop.route === 'other' ? '检测到其他线路' : '未写入中转配置')
      const recorded = await calls()
      assert.equal(recorded.filter(call => call === 'exit').length, 1)
      assert.deepEqual(recorded.slice(-2), ['exit', 'read'])
    })
  }
  for (const first of ['error', status(managed, side('unknown'))]) {
    await t.test(`retry ${first === 'error' ? 'failed read' : 'partially unreadable configuration'} via model refresh`, async sub => {
      const { page, action, calls } = await open(sub, [first, status(managed, managed)])
      assert.equal(await action.isDisabled(), true)
      assert.deepEqual(await calls(), ['read'])
      await page.getByRole('button', { name: '刷新', exact: true }).click()
      await action.filter({ hasText: '退出中转' }).waitFor()
      assert.equal(await action.isEnabled(), true)
      assert.deepEqual(await calls(), ['read', 'refresh-models', 'read'])
    })
  }
  await t.test('ownership refreshed while confirmation is open prevents the exit write', async sub => {
    const { page, action, calls } = await open(sub, [status(managed, managed), status(other, other)])
    await action.click()
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await action.filter({ hasText: '开始登录' }).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '退出中转', exact: true }).click()
    await action.filter({ hasText: '开始登录' }).waitFor()
    assert.deepEqual(await calls(), ['read', 'refresh-models', 'read'])
  })
})
