import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright'
import { build } from 'vite'

const timezone = 'Asia/Shanghai'
const origin = 'http://usage-window.test'
const apiOrigin = 'https://api.usage.invalid'
const snapshotPath = '/api/v1/usage/dashboard/snapshot-v2'
const nearMidnight = new Date('2026-11-28T23:55:00+08:00')
const nextMorning = new Date('2026-11-30T08:00:00+08:00')

test('usage records and local calendar in the running app', async t => {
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

  async function openUsage(sub, extraLogs = []) {
    const page = await browser.newPage({ timezoneId: timezone })
    sub.after(() => page.close())
    page.setDefaultTimeout(6500)
    const queries = []
    const snapshots = []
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
      if (!['/api/v1/usage', '/api/v1/usage/stats', snapshotPath].includes(path)) return route.fulfill({ json: {} })
      const query = Object.fromEntries(url.searchParams)
      const total = 100 + Number(query.end_date.slice(-2))
      if (path === snapshotPath) {
        snapshots.push(query)
        const data = {
          models: [
            { model: 'fixture-free', requests: total - 3, total_tokens: total * 100 - 310, actual_cost: 0, cost: 987.65 },
            { model: 'fixture-missing', requests: 1, total_tokens: 10, cost: 987.65 },
            { model: 'fixture-paid', requests: 2, total_tokens: 300, actual_cost: 1.25, cost: 654.32 },
          ],
          groups: [{ group_id: 17, group_name: '图表专用分组', requests: total, total_tokens: total * 100, actual_cost: 1.25, cost: 987.65 }],
          trend: [{ date: query.end_date, requests: total, input_tokens: 400, output_tokens: 100, cache_creation_tokens: 200,
            cache_read_tokens: total * 100 - 700, total_tokens: total * 100, actual_cost: 1.25, cost: 987.65 }],
        }
        return route.fulfill({ json: { code: 0, data } })
      }
      const summary = path.endsWith('/stats')
      queries.push({ summary, ...query })
      const number = Number(query.page || 1)
      const data = summary ? {
        total_requests: total, total_tokens: total * 100, total_actual_cost: 1.25, total_cost: 987.65,
        endpoints: [{ endpoint: '/v1/fixture', requests: total, total_tokens: total * 100, actual_cost: 1.25, cost: 987.65 }],
      } : {
        items: [{ id: 1, model: `${query.end_date}-page-${number}`, created_at: `${query.end_date}T00:00:00+08:00` }, ...extraLogs],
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
    return { page, usage, panel, start, end, queries, snapshots, assertPeriod }
  }

  await t.test('records and distributions show only billed amounts, including zero and missing charges', async sub => {
    const { page, panel } = await openUsage(sub, [
      { id: 2, actual_cost: 0, total_cost: 987.65 },
      { id: 3, actual_cost: 1.25, total_cost: 654.32 },
      { id: 4, total_cost: 987.65 },
    ])
    await page.setViewportSize({ width: 1250, height: 800 })
    assert.deepEqual((await panel.locator('.new-theme-cost-cell').allInnerTexts()).map(text => text.trim()),
      ['—', '$0.000000', '$1.250000', '—'])
    assert.equal(await panel.locator('.new-theme-usage-summary strong').nth(1).innerText(), '$1.250000')
    const cards = panel.locator('.usage-charts .usage-chart-card')
    await cards.getByText('fixture-paid', { exact: true }).first().waitFor()
    assert.deepEqual(await cards.locator('h3').allTextContents(), ['模型分布', '分组使用分布', '端点分布', 'Token 使用趋势'])
    await cards.nth(3).locator('canvas').waitFor()
    const firstRecord = await panel.locator('.new-theme-usage-row:not(.new-theme-usage-head)').first().boundingBox()
    const pagination = await panel.locator('.new-theme-pagination').boundingBox()
    assert.ok(firstRecord.y + firstRecord.height <= pagination.y)
    assert.doesNotMatch(await panel.textContent(), /原始费用|标准|实际消费|987\.65|654\.32/)
    for (const [index, label] of ['模型', '分组', '端点'].entries()) {
      assert.deepEqual(await cards.nth(index).locator('table thead th').allTextContents(), [label, '请求', 'Token', '扣费'])
    }
    const model = cards.nth(0)
    const firstRow = model.locator('tbody tr').first()
    assert.match(await firstRow.innerText(), /fixture-free/)
    assert.equal(await firstRow.locator('td').last().innerText(), '$0.000000')
    assert.equal(await model.locator('tbody tr').last().locator('td').last().innerText(), '—')
    await model.getByRole('button', { name: '按扣费' }).click()
    assert.match(await firstRow.innerText(), /fixture-paid.*\$1\.25/s)
    assert.equal(await model.locator('svg circle[stroke-dasharray]').first().getAttribute('stroke-dasharray'), '100 100')
    await model.getByRole('button', { name: '按 Token' }).click()
    assert.match(await firstRow.innerText(), /fixture-free/)
    await panel.getByRole('button', { name: '收起图表' }).click()
    await model.waitFor({ state: 'hidden' })
    await panel.getByRole('button', { name: '展开图表' }).click()
    await model.waitFor()
  })

  await t.test('charts use the whole filtered period and do not refetch on pagination', async sub => {
    const { panel, start, snapshots, queries, assertPeriod } = await openUsage(sub)
    const charts = panel.locator('.usage-charts')
    await charts.getByText('图表专用分组', { exact: true }).first().waitFor()
    await charts.getByText('/v1/fixture', { exact: true }).first().waitFor()
    assert.match(await charts.locator('tbody tr').filter({ hasText: '图表专用分组' }).innerText(), /128/)
    assert.equal(snapshots[0].granularity, 'day')
    assert.equal(snapshots[0].api_key_id, undefined)
    for (const key of ['include_trend', 'include_group_stats', 'include_model_stats']) assert.equal(snapshots[0][key], 'true')
    await panel.getByRole('button', { name: '下一页' }).click()
    await assertPeriod('2026-11-22', '2026-11-28', 2)
    assert.equal(snapshots.length, 1)
    assert.equal(queries.filter(q => q.summary).length, 1)
    await start.fill('2026-11-28')
    await panel.getByRole('button', { name: '查询' }).click()
    await assertPeriod('2026-11-28', '2026-11-28')
    assert.equal(snapshots.length, 2)
    const last = snapshots.at(-1)
    assert.equal(last.start_date, '2026-11-28')
    assert.equal(last.end_date, last.start_date)
    assert.equal(last.timezone, timezone)
    assert.equal(last.granularity, 'hour')
  })

  await t.test('the selected key filters records, summary and snapshot together', async sub => {
    const { page, panel, usage, snapshots, queries } = await openUsage(sub)
    await page.route('**/api/v1/groups/available', route => route.fulfill({ json: { code: 0, data: [] } }))
    await page.route('**/api/v1/keys?*', route => route.fulfill({ json: { code: 0, data: {
      items: [{ id: 42, name: '测试密钥', status: 'active' }], total: 1, pages: 1,
    } } }))
    await page.getByRole('button', { name: 'API Key', exact: true }).click()
    await page.getByText('测试密钥', { exact: true }).first().waitFor()
    await usage.click()
    await panel.getByText('fixture-paid', { exact: true }).waitFor()
    await panel.locator('.new-theme-usage-api-key-filter select').selectOption('42')
    await panel.getByText('fixture-paid', { exact: true }).waitFor()
    await panel.locator('.new-theme-usage-summary').getByText('$1.250000', { exact: true }).waitFor()
    assert.equal(snapshots.at(-1).api_key_id, '42')
    for (const summary of [true, false]) assert.equal(queries.filter(q => q.summary === summary).at(-1).api_key_id, '42')
  })

  await t.test('a failing snapshot leaves new records and endpoint stats available', async sub => {
    const { page, panel, end, assertPeriod } = await openUsage(sub)
    const charts = panel.locator('.usage-charts')
    const previous = charts.getByText('fixture-paid', { exact: true }).first()
    await previous.waitFor()
    const snapshot = url => url.origin === apiOrigin && url.pathname === snapshotPath
    await page.route(snapshot, route => route.fulfill({ status: 503, json: { message: '图表服务暂时不可用' } }))
    await end.fill('2026-11-27')
    await panel.getByRole('button', { name: '查询' }).click()
    await assertPeriod('2026-11-22', '2026-11-27')
    await charts.locator('.usage-chart-card').last().getByText(/加载失败/).waitFor()
    await previous.waitFor({ state: 'hidden' })
    assert.match(await charts.locator('tbody tr').filter({ hasText: '/v1/fixture' }).innerText(), /127/)
    await page.unroute(snapshot)
    await panel.getByRole('button', { name: '刷新' }).click()
    await previous.waitFor()
  })

  await t.test('a slow snapshot does not block records or overwrite a newer date range', async sub => {
    const { page, panel, end, assertPeriod } = await openUsage(sub)
    const oldSnapshot = url => url.pathname === snapshotPath && url.searchParams.get('end_date') === '2026-11-26'
    const delayed = Promise.withResolvers()
    await page.route(oldSnapshot, async route => {
      await delayed.promise
      await route.fulfill({ json: { code: 0, data: { models: [], groups: [], trend: [] } } })
    })
    const submit = panel.getByRole('button', { name: '查询' })
    const paidModel = panel.getByText('fixture-paid', { exact: true })
    await end.fill('2026-11-26')
    await submit.click()
    await assertPeriod('2026-11-22', '2026-11-26')
    await end.fill('2026-11-27')
    await submit.click()
    await assertPeriod('2026-11-22', '2026-11-27')
    await paidModel.waitFor()
    const stale = page.waitForResponse(response => oldSnapshot(new URL(response.url())))
    delayed.resolve()
    await (await stale).finished()
    await page.clock.runFor(50)
    assert.ok(await paidModel.isVisible())
  })

  await t.test('each request shows its own group and one three-line latency cell', async sub => {
    const { page, panel } = await openUsage(sub, [
      { id: 2, group: { id: 7, name: '历史分组' }, api_key: { group_id: 99 }, first_token_ms: 2780, duration_ms: 21230, output_tokens: 926 },
      { id: 3, group_id: 42, first_token_ms: 3170, duration_ms: 172000, output_tokens: 8170 },
      { id: 4, first_token_ms: 43620, duration_ms: 44460, output_tokens: 1872 },
      { id: 5, image_count: 1, duration_ms: 34760, output_tokens: 120 },
      { id: 6, first_token_ms: 60000, duration_ms: 300000, request_type: 'unknown', output_tokens: 50 },
    ])
    await page.setViewportSize({ width: 1250, height: 800 })
    assert.deepEqual(await panel.locator('.new-theme-usage-head > span').allTextContents(),
      ['API 密钥', '分组', '模型', 'Token', '扣费', '耗时', '时间'])
    assert.deepEqual(await panel.locator('.new-theme-usage-group').allTextContents(), ['历史分组', '分组 #42'])
    const cells = panel.locator('.usage-latency')
    assert.deepEqual(await cells.nth(1).locator('span').allTextContents(),
      ['首字', '2.78s', '总耗时', '21.23s', '输出 TPS', '43.6 tok/s'])
    assert.deepEqual(await cells.nth(2).locator('span').allTextContents(),
      ['首字', '3.17s', '总耗时', '2m 52s', '输出 TPS', '47.5 tok/s'])
    assert.deepEqual(await cells.nth(3).locator('span').allTextContents(),
      ['首字', '43.62s', '总耗时', '44.46s', '输出 TPS', '42.1 tok/s'])
    assert.deepEqual(await cells.nth(4).locator('span').allTextContents(),
      ['首字', '-', '总耗时', '34.76s', '输出 TPS', '—'])
    assert.deepEqual(await cells.nth(5).locator('span').allTextContents(),
      ['首字', '1m 0s', '总耗时', '5m 0s', '输出 TPS', '—'])
    assert.equal(await panel.locator('.new-theme-usage-table-scroll').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    const styles = await cells.evaluateAll(items => items.map(cell => ({
      bar: getComputedStyle(cell, '::before').backgroundImage,
      columns: [...cell.children].map(el => el.getBoundingClientRect().left),
      first: getComputedStyle(cell.children[1]).color,
      total: getComputedStyle(cell.children[3]).color,
    })))
    const [label, value] = styles[1].columns
    assert.ok(label < value)
    assert.deepEqual(styles[1].columns, [label, value, label, value, label, value])
    assert.match(styles[1].bar, /^linear-gradient/)
    assert.equal(styles[1].first, styles[1].total)
    assert.equal(styles[2].first, styles[1].first)
    assert.equal(styles[3].total, styles[1].total)
    assert.equal(styles[4].bar, styles[1].bar)
    assert.equal(new Set([styles[1].first, styles[2].total, styles[3].first, styles[5].total]).size, 4)
    assert.equal(new Set(styles.slice(1, 4).map(style => style.bar)).size, 3)
  })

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
    await panel.locator('.new-theme-usage-table').getByText('暂无数据', { exact: true }).waitFor()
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
