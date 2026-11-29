import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { fetchInvoiceServiceList, invoiceDevFallbackUrl } from '../src/invoice-service-list.ts'

const primary = 'https://primary.example.invalid/api/v1'
const backup = 'https://backup.example.invalid/api/v1'
const pdf = () => new Response('%PDF-1.7\n', {
  headers: {
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename*=utf-8''${encodeURIComponent('服务清单-测试.pdf')}`,
  },
})

test('requests the selected invoice with the desktop token and only the chosen mode', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pdf())
  const file = await fetchInvoiceServiceList([primary, backup], 'inv #1', 'merged', 'access')
  assert.equal(fetch.mock.callCount(), 1)
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(url.href, `${primary}/desktop/invoices/inv%20%231/service-list`)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.Authorization, 'Bearer access')
  assert.deepEqual(JSON.parse(init.body), { mode: 'merged' })
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.equal(file.fileName, '服务清单-测试.pdf')
  assert.equal(new TextDecoder().decode(file.bytes), '%PDF-1.7\n')
})

test('development fallback accepts only exact configured API bases from a loopback development page', () => {
  const page = new URL('http://127.0.0.1:5173')
  const origins = [new URL(primary).origin, new URL(backup).origin]
  for (const base of [primary, backup]) {
    const fallback = `${page.origin}/__gaoge-invoice-dev/${new URL(base).host}/api/v1`
    assert.equal(invoiceDevFallbackUrl(base, page, origins), fallback)
    assert.equal(invoiceDevFallbackUrl(base + '/', page, origins), fallback)
  }
  for (const invalid of ['https://unknown.invalid/api/v1', primary + '?query', primary + '/other', primary.replace('https:', 'http:'),
    primary.replace('primary.', 'user@primary.'), primary.replace('/api/', ':444/api/')]) {
    assert.equal(invoiceDevFallbackUrl(invalid, page, origins), undefined)
  }
  assert.equal(invoiceDevFallbackUrl(primary, page, []), undefined)
  assert.equal(invoiceDevFallbackUrl(primary, new URL('http://other.invalid'), origins), undefined)
})

test('local development prefers official routes and uses the local helper only for unavailable routes', async (t) => {
  const fallback = 'http://127.0.0.1:5173/__gaoge-invoice-dev/primary.example.invalid/api/v1'
  const calls = []
  const request = t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url.href)
    return pdf()
  })
  const generate = () => fetchInvoiceServiceList([primary, backup], 'issued-7', 'merged', 'test', fallback)
  await generate()
  assert.equal(calls.length, 1)
  request.mock.mockImplementation(async url => {
    calls.push(url.href)
    if (url.origin === new URL(primary).origin) throw new TypeError('blocked')
    if (url.origin === new URL(backup).origin) return new Response('404 page not found', { status: 404 })
    return pdf()
  })
  calls.length = 0
  await generate()
  assert.deepEqual(calls, [primary, backup, fallback].map(url => `${url}/desktop/invoices/issued-7/service-list`))
  for (const [status, reason] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'INVOICE_NOT_FOUND'], [409, 'INVOICE_SERVICE_LIST_CONFLICT']]) {
    calls.length = 0
    request.mock.mockImplementation(async url => {
      calls.push(url.href)
      return Response.json({ message: '服务器业务报错', reason }, { status })
    })
    await assert.rejects(generate, /服务器业务报错/)
    assert.equal(calls.length, 1)
  }
})

test('single-order separate can return PDF, multi-order separate returns ZIP with safe default name', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pdf())
  const single = await fetchInvoiceServiceList([primary], 'single', 'separate', 'access')
  assert.equal(single.mime, 'application/pdf')
  fetch.mock.mockImplementation(() => new Response(new Uint8Array([0x50, 0x4b, 3, 4]), {
    headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="../evil.zip"' },
  }))
  const multi = await fetchInvoiceServiceList([primary], 'multi', 'separate', 'access')
  assert.equal(multi.fileName, 'AI模型服务清单.zip')
  assert.equal(multi.mime, 'application/zip')
  await assert.rejects(fetchInvoiceServiceList([primary], 'multi', 'merged', 'access'), /格式不正确/)
})

test('rejects invalid file type, invalid magic, and actual or declared oversized downloads', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { headers: { 'content-type': 'application/json' } }))
  const download = () => fetchInvoiceServiceList([primary], 'id', 'merged', 'access')
  await assert.rejects(download, /格式不正确/)
  fetch.mock.mockImplementation(() => new Response('<html>error</html>', { headers: { 'content-type': 'application/pdf' } }))
  await assert.rejects(download, /文件内容无效/)
  fetch.mock.mockImplementation(() => new Response('%PDF-', {
    headers: { 'content-type': 'application/pdf', 'content-length': '20971521' },
  }))
  await assert.rejects(download, /大小限制/)
  let cancelled = false
  fetch.mock.mockImplementation(() => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)) },
    cancel() { cancelled = true },
  }), { headers: { 'content-type': 'application/pdf' } }))
  await assert.rejects(download, /大小限制/)
  assert.equal(cancelled, true)
})

test('only transport and gateway failures fall back; authentication and business errors stay authoritative', async (t) => {
  const download = () => fetchInvoiceServiceList([primary, backup], 'invoice', 'merged', 'access')
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.host === new URL(primary).host) throw new TypeError('connection failed')
    return pdf()
  })
  assert.equal((await download()).mime, 'application/pdf')
  assert.equal(fetch.mock.callCount(), 2)
  fetch.mock.mockImplementation((url) => url.host === new URL(primary).host ? new Response(null, { status: 502 }) : pdf())
  assert.equal((await download()).mime, 'application/pdf')
  assert.equal(fetch.mock.callCount(), 4)
  for (const status of [401, 403, 404, 409, 503]) {
    const count = fetch.mock.callCount()
    fetch.mock.mockImplementation(() => Response.json({ error: { message: '服务暂不可用', reason: 'INVOICE_TEST' } }, { status }))
    await assert.rejects(download, { message: '服务暂不可用', status })
    assert.equal(fetch.mock.callCount(), count + 1)
  }
})

test('invalid inputs and insecure public destinations never receive a token', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch')
  for (const id of ['', '.', '..', 'a/b', 'a\\b']) {
    await assert.rejects(fetchInvoiceServiceList([primary], id, 'merged', 'access'))
  }
  await assert.rejects(fetchInvoiceServiceList([primary], 'id', 'merged', ' '))
  await assert.rejects(fetchInvoiceServiceList([primary], 'id', 'unknown', 'access'))
  await assert.rejects(fetchInvoiceServiceList(['http://public.example.test/api/v1'], 'id', 'merged', 'access'))
  assert.equal(fetch.mock.callCount(), 0)
})

test('native save uses only the dialog-selected path and leaves no file on cancellation', async (t) => {
  const save = t.mock.fn(async () => null)
  const writeFile = t.mock.fn(async () => {})
  const source = readFileSync(new URL('../src/desktop-api.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source.replaceAll('import.meta.env.DEV', 'false'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const window = { __TAURI_INTERNALS__: {} }
  runInNewContext(code, {
    window, exports: {},
    require: (name) => {
      if (name === '@tauri-apps/plugin-dialog') return { save }
      if (name === '@tauri-apps/plugin-fs') return { writeFile }
      return {}
    },
  })
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4])
  const saveFile = () => window.gaogeDesktop.saveInvoiceServiceList('服务清单.zip', bytes)
  assert.equal((await saveFile()).saved, false)
  assert.equal(writeFile.mock.callCount(), 0)
  save.mock.mockImplementation(async () => '/chosen/清单.zip')
  const result = await saveFile()
  assert.equal(result.saved, true)
  assert.equal(result.filePath, '/chosen/清单.zip')
  assert.equal(save.mock.calls[1].arguments[0].filters[0].extensions[0], 'zip')
  assert.equal(writeFile.mock.calls[0].arguments[0], result.filePath)
  assert.equal(writeFile.mock.calls[0].arguments[1], bytes)
  writeFile.mock.mockImplementation(async () => { throw new Error('无法保存') })
  await assert.rejects(saveFile, /无法保存/)
})
