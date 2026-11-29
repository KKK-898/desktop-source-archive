const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const vue = readFileSync(path.join(__dirname, '../src/components/新版主题.vue'), 'utf8')
const script = vue.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
const source = ts.createSourceFile('invoice-ui.ts', script, ts.ScriptTarget.Latest, true)
const names = [
  'normalizeInvoiceTimestamp', 'pickInvoiceTimestamp', 'getInvoiceTimestampFromId',
  'normalizeInvoiceApplicationOrder', 'normalizeInvoiceApplication', 'hasServiceListInvoice',
  'openInvoiceServiceList', 'closeInvoiceServiceList', 'saveInvoiceServiceList',
]
const functions = names.map(name => {
  const node = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
  return node.getText(source)
})
const compiled = ts.transpileModule(functions.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const legacyInvoice = {
  id: 'old-invoice', order_id: 'legacy-payment', order_no: 'old-order', order_amount: 2,
  title_name: '测试公司', tax_number: 'TEST', requested_at: '2025-01-11', pdf_data_url: 'data:application/pdf;base64,test',
}

function loadPage(save = async () => ({ saved: true })) {
  const page = vm.createContext({
    authToken: { value: 'signed-in' }, authUser: { value: { id: 7 } }, invoiceError: { value: '' }, invoiceNotice: { value: '' },
    generatingServiceListId: { value: '' }, serviceListApplication: { value: null },
    invoiceKindLabel: '普通发票', invoiceTypeLabel: '信息技术服务',
    parseTimestampMillis: value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined,
    getErrorMessage: error => error.message, calls: [],
    downloadDesktopInvoiceServiceList(...args) { page.calls.push(args); return save(...args) },
  })
  vm.runInContext(compiled, page)
  return page
}

test('only an uploaded and completed invoice offers a list; an old issued invoice downloads with one click', async () => {
  const page = loadPage()
  for (const overrides of [{ pdf_data_url: '', status: 'completed' }, { status: 'waiting' }]) {
    const application = page.normalizeInvoiceApplication({ ...legacyInvoice, ...overrides })
    assert.equal(page.hasServiceListInvoice(application), false)
    await page.openInvoiceServiceList(application)
  }
  assert.equal(page.calls.length, 0)
  await page.openInvoiceServiceList(page.normalizeInvoiceApplication(legacyInvoice))
  assert.deepEqual(page.calls, [['old-invoice', 'merged', 'signed-in']])
  assert.equal(page.serviceListApplication.value, null)
  assert.match(vue, /v-if="hasServiceListInvoice\(application\)"[^>]*@click="openInvoiceServiceList\(application\)"/)
})

test('historical merged invoices keep their group size and offer both output modes', async () => {
  const page = loadPage()
  const issue = page.normalizeInvoiceApplication({ ...legacyInvoice, order_count: 3 })
  assert.equal(issue.orderCount, 3)
  await page.openInvoiceServiceList(issue)
  assert.equal(page.calls.length, 0)
  assert.equal(page.serviceListApplication.value, issue)
  page.closeInvoiceServiceList()
  assert.equal(page.serviceListApplication.value, null)
  for (const mode of ['merged', 'separate']) {
    await page.openInvoiceServiceList(issue)
    await page.saveInvoiceServiceList(issue, mode)
    assert.deepEqual(page.calls.at(-1), [issue.id, mode, 'signed-in'])
    assert.equal(page.serviceListApplication.value, null)
    assert.ok(vue.includes(`@click="saveInvoiceServiceList(serviceListApplication, '${mode}')"`))
  }
})

test('uploaded image invoices explain the PDF requirement before attempting a download', async () => {
  const page = loadPage()
  for (const original of [
    { pdf_data_url: '', pdf_url: '/file/7', pdf_name: '原票.JPG' },
    { pdf_data_url: 'data:image/png;base64,test' },
    { pdf_data_url: '', pdf_url: '/files/test.webp?download=1' },
  ]) {
    const application = page.normalizeInvoiceApplication({ ...legacyInvoice, ...original })
    await page.openInvoiceServiceList(application)
    assert.match(page.invoiceError.value, /图片.*PDF 原票/)
  }
  assert.equal(page.calls.length, 0)
})

test('a cancelled save leaves the picker available, a rejection releases it for retry, and duplicate clicks are ignored', async () => {
  let finish
  const page = loadPage(() => new Promise((resolve, reject) => { finish = { resolve, reject } }))
  const issue = page.normalizeInvoiceApplication({ ...legacyInvoice, orderCount: 2 })
  await page.openInvoiceServiceList(issue)
  const cancelled = page.saveInvoiceServiceList(issue, 'separate')
  await page.saveInvoiceServiceList(issue, 'merged')
  page.closeInvoiceServiceList()
  assert.equal(page.serviceListApplication.value, issue)
  assert.equal(page.calls.length, 1)
  finish.resolve({ saved: false })
  await cancelled
  assert.equal(page.invoiceNotice.value, '')
  assert.equal(page.generatingServiceListId.value, '')
  const failed = page.saveInvoiceServiceList(issue, 'merged')
  finish.reject(new Error('发票无法识别'))
  await failed
  assert.equal(page.invoiceError.value, '发票无法识别')
  const retry = page.saveInvoiceServiceList(issue, 'merged')
  finish.resolve({ saved: true, filePath: 'invoice.pdf' })
  await retry
  assert.match(page.invoiceNotice.value, /invoice\.pdf/)
  assert.equal(page.invoiceError.value, '')
  assert.equal(page.serviceListApplication.value, null)
})
