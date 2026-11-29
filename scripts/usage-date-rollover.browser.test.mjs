import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright'
import { build } from 'vite'

const timezone = 'Asia/Shanghai'
const origin = 'http://usage-window.test'
const apiOrigin = 'https://api.usage.invalid'
const nearMidnight = new Date('2026-11-28T23:55:00+08:00')
const nextMorning = new Date('2026-11-30T08:00:00+08:00')

test('usage dates follow the local calendar in the running app', async t => {
  const { output } = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envDir: false, logLevel: 'error',
    define: { 'import.meta.env.DEV': 'true' },
    plugins: [vue()], build: { write: false, reportCompressedSize: false },
  })
  const assets = new Map(output.map(file => [`/${file.fileName}`, file]))
  let browser
  try { browser = await chromium.launch() } catch (error) {
    if (!String(error).includes("Executable doesn't exist")) throw error
    browser = await chromium.launch({ channel: 'chrome' })
  }
  t.after(() => browser.close())

  async function openUsage(sub) {
    const page = await browser.newPage({ timezoneId: timezone })
    sub.after(() => page.close())
    page.setDefaultTimeout(6500)
    const queries = []
    await page.clock.install({ time: nearMidnight })
    await page.addInitScript(() => {
      localStorage.setItem('gaoge_desktop_auth_token', 'fixture-token')
      localStorage.setItem('gaoge_desktop_server_directory_v1', JSON.stringify({
        directory: { version: 1, defaultServerId: 'qa', servers: [{ id: 'qa', name: 'QA', rootDomain: 'usage.invalid' }] },
      }))
    })
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin === origin) {
        const file = assets.get(url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname))
        if (!file) return route.abort()
        const contentType = file.type === 'chunk' ? 'application/javascript'
          : file.fileName.endsWith('.css') ? 'text/css'
          : file.fileName.endsWith('.html') ? 'text/html' : 'application/octet-stream'
        return route.fulfill({ contentType, body: file.type === 'chunk' ? file.code : Buffer.from(file.source) })
      }
      if (url.origin !== apiOrigin) return route.abort()
      const path = url.pathname
      if (path !== '/api/v1/usage' && path !== '/api/v1/usage/stats') return route.fulfill({ json: {} })
      const summary = path.endsWith('/stats')
      const query = Object.fromEntries(url.searchParams)
      queries.push({ summary, ...query })
      const number = Number(query.page || 1)
      const total = 100 + Number(query.end_date.slice(-2))
      const data = summary ? { total_requests: total, total_tokens: total * 100 } : {
        items: [{ id: 1, model: `${query.end_date}-page-${number}`, created_at: `${query.end_date}T00:00:00+08:00` }],
        total, page: number, pages: 3, page_size: 50,
      }
      return route.fulfill({ json: { code: 0, data } })
    })
    await page.goto(`${origin}/?preview=invitation`)
    const usage = page.getByRole('button', { name: '使用明细', exact: true })
    const panel = page.getByRole('region', { name: '使用明细' })
    const start = panel.getByLabel('开始日期'), end = panel.getByLabel('结束日期')

    async function assertPeriod(from, to, number = 1) {
      await panel.getByText(`${to}-page-${number}`, { exact: true }).waitFor()
      await panel.locator('.new-theme-usage-summary').getByText(String(100 + Number(to.slice(-2))), { exact: true }).waitFor()
      assert.equal(await start.inputValue(), from)
      assert.equal(await end.inputValue(), to)
      assert.equal(await panel.locator('.new-theme-pagination > div > span').innerText(), `${number} / 3`)
      for (const summary of [true, false]) {
        const latest = queries.filter(query => query.summary === summary).at(-1)
        assert.equal(latest.start_date, from)
        assert.equal(latest.end_date, to)
        assert.equal(latest.timezone, timezone)
        if (!summary) assert.equal(latest.page, String(number))
      }
    }
    await usage.click()
    await assertPeriod('2026-11-22', '2026-11-28')
    return { page, usage, panel, start, end, queries, assertPeriod }
  }

  await t.test('midnight updates the maximum date, records and summary and resets pagination', async sub => {
    const { page, panel, end, assertPeriod } = await openUsage(sub)
    await panel.getByRole('button', { name: '下一页' }).click()
    await assertPeriod('2026-11-22', '2026-11-28', 2)
    await page.clock.fastForward('06:00')
    await assertPeriod('2026-11-23', '2026-11-29')
    assert.equal(await end.getAttribute('max'), '2026-11-29')
  })

  await t.test('re-entering after several days away queries the new week immediately', async sub => {
    const { page, usage, panel, end, queries, assertPeriod } = await openUsage(sub)
    await page.getByRole('button', { name: '我的邀请', exact: true }).click()
    await panel.waitFor({ state: 'detached' })
    const before = queries.length
    await page.clock.setSystemTime(nextMorning)
    await usage.click()
    await assertPeriod('2026-11-24', '2026-11-30')
    assert.equal(await end.getAttribute('max'), '2026-11-30')
    assert.ok(queries.slice(before).every(query => query.end_date === '2026-11-30'))
  })

  await t.test('failure loading a new week clears the old records and summary, and refresh recovers', async sub => {
    const { page, usage, panel, assertPeriod } = await openUsage(sub)
    await page.getByRole('button', { name: '我的邀请', exact: true }).click()
    await panel.waitFor({ state: 'detached' })
    const usageEndpoints = url => url.origin === apiOrigin && ['/api/v1/usage', '/api/v1/usage/stats'].includes(url.pathname)
    await page.route(usageEndpoints, route => route.fulfill({ status: 503, json: { message: '明细服务暂时不可用' } }))
    await page.clock.setSystemTime(nextMorning)
    await usage.click()
    await page.locator('.new-theme-toast.error').getByText('明细服务暂时不可用', { exact: true }).waitFor()
    await panel.getByText('暂无数据', { exact: true }).waitFor()
    assert.equal(await panel.getByText('2026-11-28-page-1', { exact: true }).count(), 0)
    assert.deepEqual(await panel.locator('.new-theme-usage-summary strong').allTextContents(), ['--', '--', '--'])
    await page.unroute(usageEndpoints)
    await panel.getByRole('button', { name: '刷新' }).click()
    await assertPeriod('2026-11-24', '2026-11-30')
  })

  await t.test('focus after sleep catches up without waiting for a delayed timer', async sub => {
    const { page, end, assertPeriod } = await openUsage(sub)
    await page.clock.setSystemTime(nextMorning)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await assertPeriod('2026-11-24', '2026-11-30')
    assert.equal(await end.getAttribute('max'), '2026-11-30')
  })

  await t.test('an explicit history query can precede startup and survives midnight and refresh', async sub => {
    const { page, start, end, panel, assertPeriod } = await openUsage(sub)
    await start.fill('2026-10-01')
    await end.fill('2026-10-11')
    await panel.getByRole('button', { name: '查询' }).click()
    await assertPeriod('2026-10-01', '2026-10-11')
    await page.clock.fastForward('06:00')
    assert.equal(await end.getAttribute('max'), '2026-11-29')
    await Promise.all([
      ...['/api/v1/usage', '/api/v1/usage/stats'].map(path => page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.pathname === path && url.searchParams.get('end_date') === '2026-10-11'
      })),
      panel.getByRole('button', { name: '刷新' }).click(),
    ])
    await assertPeriod('2026-10-01', '2026-10-11')
  })
})
