import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright'
import { build } from 'vite'

test('mobile connection page checks the component before offering its update', async t => {
  const compiled = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envDir: false, logLevel: 'error',
    plugins: [vue(), {
      name: 'mobile-panel-test',
      resolveId(id) { if (id === 'virtual:mobile-panel') return '\0mobile-panel' },
      load(id) {
        if (id === '\0mobile-panel') return `import { createApp } from 'vue'
          import Panel from '/src/components/MobileConnectionPanel.vue'
          createApp(Panel).mount('#app')`
      },
    }],
    build: { write: false, rollupOptions: { input: 'virtual:mobile-panel' } },
  })
  let browser
  try { browser = await chromium.launch() }
  catch (error) {
    if (!String(error).includes("Executable doesn't exist")) throw error
    browser = await chromium.launch({ channel: 'chrome' })
  }
  t.after(() => browser.close())
  const entry = compiled.output.find(item => item.type === 'chunk' && item.isEntry)
  const css = compiled.output.filter(item => item.fileName.endsWith('.css')).map(item => item.source).join('\n')
  const update = { state: 'installed', installedVersion: '1.0.1', latestVersion: '1.0.2', updateAvailable: true,
    compatible: true, platform: 'windows-x86_64', totalBytes: 2048, downloadBytes: 0, error: null }
  const popover = '.mobile-update-popover'
  async function scenario(sub, { running = false } = {}) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    sub.after(() => page.close())
    await page.clock.install()
    await page.addInitScript(({ cached, running }) => {
      const calls = window.componentCalls = []
      let status = cached
      window.__TAURI_INTERNALS__ = { async invoke(command) {
        calls.push(command)
        if (command === 'mobile_component_status') return status
        if (command === 'mobile_component_check') return new Promise(resolve => {
          window.finishComponentCheck = result => { status = result; resolve(result) }
        })
        if (command === 'mobile_component_install') return { ...status, state: 'downloading' }
        if (command === 'mobile_connection_stop') running = false
        if (command === 'mobile_connection_status' || command === 'mobile_connection_stop') return {
          state: running ? 'running' : 'stopped', runtimeAvailable: true, relayConfigured: true,
          devices: [], username: 'tester', relayUrl: '', pairing: null, hasPassword: true,
        }
        throw new Error(`Unexpected command: ${command}`)
      } }
    }, { cached: update, running })
    // Route all resources to the in-memory build. No live app data or remote server is involved.
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/') return route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="app"></div><script type="module" src="/panel.js"></script>` })
      if (path === '/panel.js') return route.fulfill({ contentType: 'application/javascript', body: entry.code })
      return route.abort()
    })
    await page.goto('http://mobile-panel.test/')
    await page.waitForFunction(() => Boolean(window.finishComponentCheck))
    assert.equal(await page.locator(popover).isVisible(), false, 'a cached update cannot trigger a new notice')
    return page
  }
  async function finish(page, result) {
    await page.evaluate(async result => {
      window.finishComponentCheck(result)
      await new Promise(requestAnimationFrame)
    }, result)
  }
  await t.test('dismissal survives status polling and manual rechecks during the same visit', async sub => {
    const page = await scenario(sub)
    await finish(page, update)
    const notice = page.locator(popover)
    await notice.waitFor()
    assert.match(await notice.innerText(), /1\.0\.2/)
    await notice.getByRole('button', { name: '关闭更新提示' }).click()
    const before = await page.evaluate(() => componentCalls.filter(c => c === 'mobile_component_status').length)
    await page.clock.fastForward(6000)
    await page.waitForFunction(n => componentCalls.filter(c => c === 'mobile_component_status').length > n, before)
    assert.equal(await notice.isVisible(), false)
    await page.getByRole('button', { name: '检查更新', exact: true }).click()
    assert.equal(await page.evaluate(() => componentCalls.filter(c => c === 'mobile_component_check').length), 2)
    await finish(page, update)
    assert.equal(await notice.isVisible(), false)
    assert.equal(await page.evaluate(() => componentCalls.includes('mobile_component_install')), false)
  })
  await t.test('update action starts the native installer exactly once', async sub => {
    const page = await scenario(sub)
    await finish(page, update)
    await page.locator(popover).getByRole('button', { name: '立即更新' }).click()
    assert.equal(await page.evaluate(() => componentCalls.filter(c => c === 'mobile_component_install').length), 1)
  })
  await t.test('during an active connection the update action appears only after stopping it', async sub => {
    const page = await scenario(sub, { running: true })
    await finish(page, update)
    const notice = page.locator(popover)
    await notice.waitFor()
    assert.match(await notice.innerText(), /关闭.*连接/)
    assert.equal(await notice.getByRole('button', { name: '立即更新', disabled: false }).count(), 0)
    assert.equal(await page.evaluate(() => componentCalls.includes('mobile_component_install')), false)
    await page.getByRole('button', { name: '关闭连接', exact: true }).click()
    await notice.getByRole('button', { name: '立即更新', disabled: false }).click()
    const actions = await page.evaluate(() => componentCalls.filter(c => ['mobile_connection_stop', 'mobile_component_install'].includes(c)))
    assert.deepEqual(actions, ['mobile_connection_stop', 'mobile_component_install'])
  })
  for (const [name, details] of Object.entries({
    'already up to date': { installedVersion: update.latestVersion, updateAvailable: false },
    'first install': { state: 'not_installed', installedVersion: null, compatible: false, updateAvailable: false },
    'failed remote check with a stale available update': { state: 'error', error: '组件服务器暂不可用' },
  })) {
    await t.test(`${name} does not open an update notice`, async sub => {
      const page = await scenario(sub)
      await finish(page, { ...update, ...details })
      assert.equal(await page.locator(popover).isVisible(), false)
      assert.equal(await page.evaluate(() => componentCalls.includes('mobile_component_install')), false)
    })
  }
})
