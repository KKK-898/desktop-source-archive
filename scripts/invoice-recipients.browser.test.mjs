import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright'
import { build } from 'vite'

const origin = 'http://invoice-window.test'
const api = 'https://api.invoice.invalid/api/v1'
const admin = 'https://ruanjianhoutai.invoice.invalid/api'
const owner = { id: 42, email: 'payer@example.invalid' }
const recipient = 'finance@example.invalid'
const token = 'abcdef01'.repeat(8)
const paidAt = '2026-12-21T10:00:00+08:00'
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test('desktop invoice recipient selection', async t => {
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

  async function openInvoices(sub, {
    echoAddress = true, saved = [], rejectRecipient = false, bookOffline = false, orderType = 'official_sub',
    legacyInvoices = false, legacyBook = false, rejectSave = false, omitSavedItem = false,
    unverifiedSave = false, waitForSave, advanceClock = false,
  } = {}) {
    const page = await browser.newPage({ viewport: { width: 1250, height: 800 }, serviceWorkers: 'block' })
    sub.after(() => page.close())
    page.setDefaultTimeout(7000)
    if (advanceClock) await page.clock.install()
    await page.addInitScript(user => {
      localStorage.setItem('gaoge_desktop_auth_token', 'fixture-token')
      localStorage.setItem('gaoge_desktop_refresh_token', 'fixture-refresh')
      localStorage.setItem('gaoge_desktop_user', JSON.stringify(user))
      localStorage.setItem('gaoge_desktop_server_directory_v1', JSON.stringify({
        directory: { version: 1, defaultServerId: 'qa', servers: [{ id: 'qa', name: 'QA', rootDomain: 'invoice.invalid' }] },
      }))
      localStorage.setItem(`gaoge_desktop_invoice_titles_${user.id}`, JSON.stringify([
        { id: 'title-1', title: '测试公司', taxNumber: '913100000000000001' },
      ]))
    }, owner)

    const actions = []
    const submissions = []
    const invoiceRequests = []
    const orderNo = orderType === 'balance' ? 'RECHARGE-987' : 'SUB-987'
    sub.after(() => {
      assert.ok(invoiceRequests.some(request => request.url === api + '/user/invoices/recipients'))
      for (const request of invoiceRequests) {
        if (legacyInvoices && request.url.startsWith(admin + '/v2/desktop/invoices')) {
          assert.equal(request.method, 'GET')
          continue
        }
        assert.equal(request.authorization, 'Bearer fixture-token')
        assert.ok([api + '/user/invoices/recipients', api + '/user/invoices'].includes(request.url))
        for (const field of ['email', 'user', 'userId', 'orderId']) {
          assert.equal(request.body?.[field], undefined)
        }
        if (request.body?.action) {
          const { action } = request.body
          assert.ok(['list', 'send_recipient_code', 'verify_save', 'default', 'delete'].includes(action))
          if (action === 'list') assert.deepEqual(request.body, { action: 'list' })
          else assert.equal(request.body.token, request.sessionToken)
          if (action !== 'verify_save') assert.equal(request.body.code, undefined)
        }
        if (request.body?.orders) {
          assert.ok(request.body.recipientId)
          assert.equal(request.body.recipientToken, request.sessionToken)
          assert.ok(request.body.recipientEmail)
          assert.equal(request.body.code, undefined)
        }
      }
    })
    let items = saved.map(item => ({ ...item }))
    let nextId = items.length + 1
    let sessionToken = ''
    const pendingCodes = new Set()
    const refreshes = []
    const history = !orderType ? [] : [{
      id: 'old-invoice', status: 'waiting', orderId: '15', orderNo: 'SUB-15', orderAmount: 120,
      titleName: '测试公司', taxNumber: '913100000000000001', requestedAt: paidAt,
      ...(legacyInvoices && { status: 'completed', pdfUrl: admin + '/v1/desktop/invoices/old-invoice/file' }),
    }]
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === origin) {
        const file = assets.get(url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname))
        if (!file) return route.abort()
        const contentType = file.type === 'chunk' ? 'application/javascript'
          : file.fileName.endsWith('.css') ? 'text/css'
          : file.fileName.endsWith('.html') ? 'text/html' : 'application/octet-stream'
        return route.fulfill({ contentType, body: file.type === 'chunk' ? file.code : Buffer.from(file.source) })
      }
      const path = url.origin + url.pathname
      const reply = data => route.fulfill({ json: { success: true, data } })
      if (path === api + '/auth/me') return reply(owner)
      if (path === api + '/auth/refresh') refreshes.push(request.method())
      if (path === api + '/payment/orders/my' && !orderType) return reply({ items: [], total: 0, pages: 1 })
      if (path === api + '/payment/orders/my') return reply({
        items: [{ id: 987, out_trade_no: orderNo, order_type: orderType,
          pay_amount: 150, status: 'COMPLETED', paid_at: paidAt }],
        total: 1, pages: 1,
      })
      if (url.pathname.includes('/invoices') && request.method() !== 'OPTIONS') {
        invoiceRequests.push({
          method: request.method(), url: request.url(), authorization: request.headers().authorization, sessionToken,
          body: request.method() === 'POST' ? request.postDataJSON() : undefined,
        })
      }
      if (path === api + '/user/invoices/recipients' && request.method() === 'POST') {
        const body = request.postDataJSON()
        actions.push(body)
        const { action, id, recipientEmail, remark } = body
        if (bookOffline) return route.fulfill({ status: 404, contentType: 'text/plain', body: '404 page not found' })
        const book = () => ({ items, hasRecipients: items.length > 0, verified: true, token: sessionToken })
        if (action === 'list') {
          if (legacyBook) return reply({ items: [], hasRecipients: items.length > 0, verified: false })
          sessionToken = sessionToken ? '0' + token.slice(1) : token
          return reply(book())
        }
        if (!sessionToken || body.token !== sessionToken) return route.fulfill({ status: 403, json: { message: '会话已过期' } })
        const binding = JSON.stringify([body.token, id || '', recipientEmail])
        if (action === 'send_recipient_code' && recipientEmail) {
          pendingCodes.add(binding)
          return reply({ items: [], verified: false, sent: true })
        }
        if (action === 'verify_save') {
          if (!pendingCodes.has(binding) || body.code !== '123456') return route.fulfill({ status: 400,
            json: { success: false, error: { reason: 'INVOICE_DESTINATION_INVALID', message: '验证码错误或已过期' } } })
          pendingCodes.delete(binding)
          if (omitSavedItem) return reply(book())
          if (waitForSave) await waitForSave
          if (rejectSave) return route.fulfill({ status: 409,
            json: { success: false, error: { reason: 'INVOICE_RECIPIENT_LIMIT', message: '最多保存 4 个收票邮箱' } } })
          const current = items.find(item => item.id === id)
          if (body.isDefault) items.forEach(item => { item.isDefault = false })
          const item = { recipientEmail, remark, isDefault: body.isDefault || !items.length, verified: !unverifiedSave }
          if (current) Object.assign(current, item)
          else items.push({ id: `r${nextId++}`, ...item })
          return reply(book())
        }
        if (!['default', 'delete'].includes(action)) return route.fulfill({ status: 400, json: { message: '操作未授权' } })
        if (action === 'default') items.forEach(item => { item.isDefault = item.id === id })
        if (action === 'delete') items = items.filter(item => item.id !== id)
        return reply(book())
      }
      if (legacyInvoices && path === api + '/user/invoices') {
        return route.fulfill({ status: 404, contentType: 'text/plain', body: '404 page not found' })
      }
      if (path === (legacyInvoices ? admin + '/v2/desktop/invoices' : api + '/user/invoices')) {
        if (request.method() === 'GET') return reply(history)
        if (request.method() === 'POST') {
          const body = request.postDataJSON()
          submissions.push(body)
          if (rejectRecipient && body.recipientId) {
            items = []
            return route.fulfill({ status: 403,
              json: { success: false, error: { reason: 'INVOICE_ACCOUNT_RECIPIENT_SESSION', message: '邮箱列表已过期' } } })
          }
          const application = {
            id: 'new-invoice', orders: body.orders, titleName: body.titleName, taxNumber: body.taxNumber,
            status: 'waiting', requestedAt: paidAt, ...(echoAddress && { recipientEmail: body.recipientEmail }),
          }
          history.unshift(application)
          return reply(application)
        }
      }
      if (path.startsWith(api + '/') || path.startsWith(admin + '/')) return route.fulfill({ json: {} })
      return route.abort()
    })
    await page.goto(origin + '/?preview=invitation')
    await button(page, '发票管理').click()
    const order = page.getByRole('checkbox', { name: '选择在线支付订单 ' + orderNo })
    if (orderType) {
      await order.waitFor()
      await page.getByRole('tab', { name: /已开票\s*1/ }).waitFor()
    }
    const manager = page.locator('.invoice-recipients')
    const editor = page.locator('.invoice-recipient-dialog')
    const dialog = page.locator('.invoice-apply-dialog')
    const select = dialog.locator('select.invoice-recipient-select')
    const confirm = button(dialog, '确认合并开票')
    async function requestCode() {
      const target = (await editor.getByPlaceholder('请输入接收邮箱').inputValue()).trim().toLowerCase()
      await button(editor, '获取验证码').click()
      await editor.getByRole('status').filter({ hasText: target }).filter({ hasText: '已发送' }).waitFor()
      assert.equal(actions.at(-1).action, 'send_recipient_code')
      assert.equal(actions.at(-1).recipientEmail, target)
    }
    async function enterCode(action = '验证并添加', code = '123456') {
      await editor.getByPlaceholder('6 位验证码').fill(code)
      await button(editor, action).click()
    }
    async function startAdd(scope = manager, email = recipient) {
      await button(scope, '添加接收邮箱').click()
      const address = editor.getByPlaceholder('请输入接收邮箱')
      assert.equal(await address.inputValue(), '')
      assert.doesNotMatch(await editor.innerText(), /payer@|登录账号邮箱/)
      assert.ok(await button(editor, '验证并添加').isDisabled())
      await address.fill(email)
      await requestCode()
    }
    async function chooseOrder() {
      await order.check()
      await button(page, '申请合并开票').click()
      await select.waitFor()
    }
    async function submit(expectedId) {
      if (!(await dialog.isVisible())) await chooseOrder()
      assert.equal(await select.inputValue(), expectedId)
      await confirm.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(submissions.length, 1)
      const [body] = submissions
      assert.equal(body.orders[0].orderAmount, 150)
      assert.equal(body.orders[0].orderNo, orderNo)
      assert.equal(JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes(sessionToken), false)
      return body
    }
    if (saved.length && !legacyBook && !bookOffline) await manager.locator('.address').first().waitFor()
    return { page, manager, editor, actions, submit, submissions, history, chooseOrder, dialog, select,
      confirm, requestCode, enterCode, startAdd, refreshes, invoiceRequests }
  }

  await t.test('no built-in mailbox, including the login address, can be selected before verification and saving', async sub => {
    const { page, manager, dialog, editor, actions, chooseOrder, select, confirm, startAdd, enterCode, submit } =
      await openInvoices(sub, { echoAddress: false })
    assert.doesNotMatch(await manager.innerText(), /payer@|开票时可直接使用/)
    await chooseOrder()
    assert.equal(await select.inputValue(), '')
    assert.equal(await select.locator('option:not([disabled])').count(), 0)
    assert.doesNotMatch(await select.innerText(), /payer@/)
    assert.ok(await confirm.isDisabled())
    await startAdd(dialog, owner.email)
    await enterCode('验证并添加', '000000')
    await editor.getByText('验证码错误或已过期').waitFor()
    assert.equal(await select.locator('option:not([disabled])').count(), 0)
    await enterCode()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(await select.locator('option:not([disabled])').count(), 1)
    assert.equal(actions.at(-1).action, 'verify_save')
    assert.equal(actions.at(-1).recipientEmail, owner.email)
    const body = await submit('r1')
    assert.equal(body.recipientEmail, owner.email)
    assert.equal(body.recipientId, 'r1')
    assert.equal(body.recipientToken, token)
    assert.doesNotMatch(await page.locator('body').innerText(), /邮件已发送|发送成功|已投递|已安排发送/)
    await page.getByText(/后台未确认接收邮箱/).waitFor()
    await page.getByRole('tab', { name: /已开票/ }).click()
    await page.getByText('old-invoice', { exact: true }).waitFor()
    await page.getByText('new-invoice', { exact: true }).waitFor()
    assert.equal(await page.getByText('接收邮箱未确认', { exact: true }).count(), 2)
  })

  await t.test('an account without any orders can verify and save an alternate mailbox', async sub => {
    const { manager, actions, submissions, startAdd, enterCode } = await openInvoices(sub, { orderType: null })
    await startAdd()
    await enterCode()
    await manager.locator('.address').getByText(recipient).waitFor()
    await manager.page().getByText('接收邮箱已添加。', { exact: true }).waitFor()
    assert.deepEqual(actions.map(item => item.action), ['list', 'send_recipient_code', 'verify_save'])
    assert.equal(actions[1].recipientEmail, recipient)
    assert.equal(submissions.length, 0)
  })

  await t.test('a recharge-only user verifies the entered mailbox without selecting a subscription order', async sub => {
    const { page, editor, actions, submit, history, startAdd, enterCode } = await openInvoices(sub, { orderType: 'balance' })
    await startAdd()
    assert.equal(await editor.locator('select').count(), 0)
    assert.doesNotMatch(await editor.innerText(), /订单|订阅|payer@|登录账号邮箱/)
    await editor.getByPlaceholder('备注（选填）').fill('财务')
    await enterCode()
    await editor.waitFor({ state: 'hidden' })
    const mutations = actions.filter(item => item.action !== 'list')
    assert.deepEqual(mutations, [
      { action: 'send_recipient_code', token, id: '', recipientEmail: recipient },
      { action: 'verify_save', token, id: '', recipientEmail: recipient, remark: '财务', isDefault: true, code: '123456' },
    ])
    const body = await submit('r1')
    assert.equal(body.recipientEmail, recipient)
    assert.equal(body.recipientId, 'r1')
    assert.equal(body.recipientToken, token)
    assert.equal(body.code, undefined)
    await page.getByRole('tab', { name: /已开票/ }).click()
    await page.locator('.invoice-mail-cell').getByText(recipient, { exact: true }).waitFor()
    Object.assign(history[0], { status: 'completed', pdfUrl: admin + '/v1/desktop/invoices/new-invoice/file', mail: { status: 'sent' } })
    await button(page, '刷新状态').click()
    await page.locator('.invoice-mail-cell').getByText('邮件已发送').waitFor()
    await button(page, '下载发票').waitFor()
    assert.ok(await button(page, '生成服务清单').evaluate(button =>
      button.getBoundingClientRect().right <= button.closest('.new-theme-invoice-table').getBoundingClientRect().right))
  })

  const savedRecipient = () => ({ id: 'r1', recipientEmail: recipient, remark: '财务', isDefault: true, verified: true })

  await t.test('switching recipients clears the old code and keeps cooldowns scoped to each address', async sub => {
    const { editor, manager, actions, startAdd, requestCode, enterCode } = await openInvoices(sub)
    await startAdd(manager, recipient.toUpperCase())
    const address = editor.getByPlaceholder('请输入接收邮箱')
    const code = editor.getByPlaceholder('6 位验证码')
    const save = button(editor, '验证并添加')
    await code.fill('123456')
    assert.ok(await save.isEnabled())
    const second = 'accounting@example.invalid'
    await address.fill(second)
    assert.equal(await code.inputValue(), '')
    assert.ok(await save.isDisabled())
    assert.doesNotMatch(await editor.innerText(), /finance@|payer@/)
    await address.fill(recipient)
    assert.ok(await editor.getByRole('button', { name: /秒后/ }).isDisabled())
    await address.fill(second)
    await requestCode()
    await enterCode()
    await manager.locator('.address').getByText(second).waitFor()
    assert.deepEqual(actions.filter(item => item.action === 'send_recipient_code').map(item => item.recipientEmail),
      [recipient, second])
    assert.deepEqual(actions.filter(item => item.action === 'verify_save').map(item => item.recipientEmail), [second])
  })

  await t.test('a five-minute-old code cannot be submitted until another code is requested', async sub => {
    const { page, editor, manager, startAdd, requestCode, enterCode, actions } = await openInvoices(sub, { advanceClock: true })
    await startAdd()
    await editor.getByPlaceholder('6 位验证码').fill('123456')
    await page.clock.fastForward(301_000)
    assert.ok(await button(editor, '验证并添加').isDisabled())
    assert.equal(actions.filter(item => item.action === 'verify_save').length, 0)
    await requestCode()
    await enterCode()
    await manager.locator('.address').getByText(recipient).waitFor()
  })

  await t.test('pending and rejected saves never expose the draft as an address option', async sub => {
    let finish
    const waitForSave = new Promise(resolve => { finish = resolve })
    const { page, manager, editor, dialog, startAdd, enterCode, chooseOrder, select, confirm, submissions } =
      await openInvoices(sub, { rejectSave: true, waitForSave })
    await chooseOrder()
    await startAdd(dialog)
    const requested = page.waitForRequest(request => request.url() === api + '/user/invoices/recipients'
      && request.method() === 'POST' && request.postDataJSON().action === 'verify_save')
    try {
      await enterCode()
      await requested
      assert.equal(await select.locator('option:not([disabled])').count(), 0)
      assert.equal(await manager.locator('.address').count(), 0)
    } finally {
      finish()
    }
    await editor.getByRole('alert').waitFor()
    await button(editor, '取消').click()
    assert.equal(await select.inputValue(), '')
    assert.ok(await confirm.isDisabled())
    assert.equal(submissions.length, 0)
  })

  await t.test('a missing address book blocks applications but keeps previously issued invoices accessible', async sub => {
    const { page, manager, dialog, confirm, chooseOrder, select, submissions } =
      await openInvoices(sub, { legacyInvoices: true, bookOffline: true })
    await manager.getByRole('status').getByText(/常用邮箱服务暂不可用/).waitFor()
    assert.doesNotMatch(await manager.innerText(), /仍可用账号邮箱|直接使用|payer@/)
    await chooseOrder()
    assert.ok(await confirm.isDisabled())
    assert.equal(await select.locator('option:not([disabled])').count(), 0)
    assert.equal(submissions.length, 0)
    await button(dialog, '取消').click()
    await page.getByRole('tab', { name: /已开票/ }).click()
    await page.getByText('old-invoice', { exact: true }).waitFor()
    await button(page, '下载发票').waitFor()
  })

  await t.test('an old server cannot cause a code to be sent to the account mailbox', async sub => {
    const { manager, actions, dialog, confirm, chooseOrder } =
      await openInvoices(sub, { saved: [savedRecipient()], legacyBook: true })
    await manager.getByRole('status').getByText(/当前服务器尚未支持接收邮箱验证/).waitFor()
    assert.ok(await button(manager, '添加接收邮箱').isDisabled())
    await chooseOrder()
    assert.ok(await button(dialog, '添加接收邮箱').isDisabled())
    assert.ok(await confirm.isDisabled())
    assert.deepEqual(actions, [{ action: 'list' }])
  })

  for (const scenario of ['omitSavedItem', 'unverifiedSave']) {
    await t.test(`only a confirmed verified row becomes selectable (${scenario})`, async sub => {
      const { editor, dialog, select, confirm, chooseOrder, startAdd, enterCode } =
        await openInvoices(sub, { [scenario]: true })
      await chooseOrder()
      await startAdd(dialog)
      await enterCode()
      await editor.getByRole('alert').waitFor()
      await button(editor, '取消').click()
      assert.equal(await select.locator('option:not([disabled])').count(), 0)
      assert.ok(await confirm.isDisabled())
    })
  }

  await t.test('even a saved login address never falls back to a legacy invoice endpoint', async sub => {
    const { dialog, chooseOrder, confirm, invoiceRequests, submissions } =
      await openInvoices(sub, { legacyInvoices: true, saved: [{ ...savedRecipient(), recipientEmail: owner.email }] })
    await chooseOrder()
    await confirm.click()
    await dialog.getByRole('alert').waitFor()
    assert.equal(submissions.length, 0)
    const posts = invoiceRequests.filter(request => request.body?.orders)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].url, api + '/user/invoices')
    assert.equal(posts[0].body.recipientEmail, owner.email)
    assert.equal(posts[0].body.recipientToken, token)
  })

  await t.test('a legacy unverified default stays unavailable until the saved address is verified', async sub => {
    const { manager, editor, dialog, select, confirm, actions, chooseOrder, requestCode, enterCode, submit } =
      await openInvoices(sub, { saved: [{ ...savedRecipient(), verified: false }] })
    const row = manager.locator('.address')
    await row.getByText('待验证', { exact: true }).waitFor()
    assert.equal(await row.getByText('默认', { exact: true }).count(), 0)
    assert.equal(await button(row, '设为默认').count(), 0)
    await chooseOrder()
    assert.equal(await select.inputValue(), '')
    assert.equal(await select.locator('option:not([disabled])').count(), 0)
    assert.ok(await confirm.isDisabled())
    await button(dialog, '取消').click()
    assert.deepEqual(actions, [{ action: 'list' }])
    await button(row, '去验证').click()
    assert.equal(await editor.getByPlaceholder('请输入接收邮箱').inputValue(), recipient)
    await requestCode()
    assert.equal(actions.at(-1).id, 'r1')
    await enterCode('验证并保存')
    await editor.waitFor({ state: 'hidden' })
    await row.getByText('默认', { exact: true }).waitFor()
    const body = await submit('r1')
    assert.equal(body.recipientEmail, recipient)
  })

  await t.test('loaded addresses need no account code, and edits verify the new destination before default and delete', async sub => {
    const { manager, editor, actions, submit, requestCode, enterCode } = await openInvoices(sub, { saved: [savedRecipient(),
      { id: 'r2', recipientEmail: 'billing@example.invalid', remark: '备用', isDefault: false, verified: true }] })
    assert.deepEqual(actions, [{ action: 'list' }])
    assert.equal(await button(manager, '查看常用邮箱').count(), 0)
    const second = manager.locator('.address').filter({ hasText: '备用' })
    await button(second, '编辑').click()
    assert.doesNotMatch(await editor.innerText(), /登录账号邮箱|payer@/)
    const email = editor.getByPlaceholder('请输入接收邮箱')
    await email.fill('incorrect')
    await button(editor, '获取验证码').click()
    await editor.getByText('请输入一个有效的接收邮箱。').waitFor()
    await email.fill(recipient.toUpperCase())
    await button(editor, '获取验证码').click()
    await editor.getByText('此邮箱已保存，请直接选择。').waitFor()
    assert.deepEqual(actions, [{ action: 'list' }])
    await email.fill('accounting@example.invalid')
    await requestCode()
    assert.equal(actions.at(-1).id, 'r2')
    await enterCode('验证并保存')
    await second.getByText('accounting@example.invalid').waitFor()
    await button(second, '设为默认').click()
    await second.getByText('默认', { exact: true }).waitFor()
    await button(manager.locator('.address').filter({ hasText: '财务' }), '删除').click()
    await button(editor, '确认删除').click()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(await manager.locator('.address').count(), 1)
    const body = await submit('r2')
    assert.equal(body.recipientEmail, 'accounting@example.invalid')
    assert.deepEqual(actions.slice(-3).map(item => [item.action, item.id]), [['verify_save', 'r2'], ['default', 'r2'], ['delete', 'r1']])
    assert.equal(actions.at(-3).token, token)
  })

  await t.test('the fourth address needs a fresh code and prevents additional saves in both views', async sub => {
    const saved = [savedRecipient(), ...[2, 3].map(index => ({
      id: `r${index}`, recipientEmail: `office${index}@example.invalid`, remark: '', isDefault: false, verified: true,
    }))]
    const { manager, editor, dialog, select, enterCode, chooseOrder, startAdd } = await openInvoices(sub, { saved })
    await startAdd(manager, 'fourth@example.invalid')
    await enterCode()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(await manager.locator('.address').count(), 4)
    assert.ok(await button(manager, '添加接收邮箱').isDisabled())
    await chooseOrder()
    assert.ok(await button(dialog, '添加接收邮箱').isDisabled())
    assert.equal(await select.locator('option:not([disabled])').count(), 4)
    await select.selectOption('r4')
    assert.equal(await select.inputValue(), 'r4')
  })

  await t.test('a rejected session refreshes the list without resending a code or retrying an application', async sub => {
    const { page, dialog, editor, select, chooseOrder, actions, submissions, refreshes, confirm, startAdd, enterCode } =
      await openInvoices(sub, { rejectRecipient: true })
    await chooseOrder()
    await startAdd(dialog)
    await enterCode()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(await select.inputValue(), 'r1')
    const renewed = page.waitForResponse(response => response.url() === api + '/user/invoices/recipients'
      && response.request().method() === 'POST' && response.request().postDataJSON().action === 'list')
    await confirm.click()
    await renewed
    await dialog.getByRole('alert').waitFor()
    assert.ok(await confirm.isDisabled())
    assert.equal(await select.locator('option:not([disabled])').count(), 0)
    assert.doesNotMatch(await select.innerText(), /payer@/)
    assert.equal(submissions.length, 1)
    assert.equal(refreshes.length, 0)
    assert.deepEqual(actions.map(item => item.action), ['list', 'send_recipient_code', 'verify_save', 'list'])
  })

  await t.test('session timeout silently reloads verified addresses and uses the fresh grant', async sub => {
    const { page, select, actions, chooseOrder, submit } =
      await openInvoices(sub, { saved: [savedRecipient()], advanceClock: true })
    await chooseOrder()
    assert.equal(await select.inputValue(), 'r1')
    const renewed = page.waitForResponse(response => response.url() === api + '/user/invoices/recipients'
      && response.request().method() === 'POST' && response.request().postDataJSON().action === 'list')
    await page.clock.fastForward(30 * 60_000 + 1000)
    await renewed
    await select.selectOption('r1')
    assert.deepEqual(actions, [{ action: 'list' }, { action: 'list' }])
    const body = await submit('r1')
    assert.notEqual(body.recipientToken, token)
  })
})
