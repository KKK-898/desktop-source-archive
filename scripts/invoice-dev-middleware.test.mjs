import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createServer as createViteServer, resolveConfig } from 'vite'
import { invoiceDevPlugin } from './invoice-dev-middleware.ts'

const primaryHost = 'api-primary.example.invalid'
const backupHost = 'api-backup.example.invalid'
const trustedOrigins = `https://${primaryHost},https://${backupHost}`

test('real Vite checks private preflights before its global CORS policy and excludes the route from builds', async (t) => {
  const previous = process.env.VITE_GAOGE_CODEX_RELAY_ORIGINS
  process.env.VITE_GAOGE_CODEX_RELAY_ORIGINS = trustedOrigins
  t.after(() => {
    if (previous === undefined) delete process.env.VITE_GAOGE_CODEX_RELAY_ORIGINS
    else process.env.VITE_GAOGE_CODEX_RELAY_ORIGINS = previous
  })
  const config = { configFile: false, envDir: false, plugins: [invoiceDevPlugin()], server: { port: 0, host: '127.0.0.1', watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true }, publicDir: false, logLevel: 'error' }
  const production = await resolveConfig(config, 'build', 'production')
  assert.equal(production.plugins.some(plugin => plugin.name === 'local-invoice-service-list'), false)
  const vite = await createViteServer(config)
  t.after(() => vite.close())
  await vite.listen()
  const origin = new URL(vite.resolvedUrls.local[0]).origin
  const route = `${origin}/__gaoge-invoice-dev/${backupHost}/api/v1/desktop/invoices/test/service-list`
  for (const method of ['OPTIONS', 'POST']) {
    const foreign = await fetch(route, { method, headers: { Origin: 'http://localhost:1234', 'Access-Control-Request-Method': 'POST' } })
    assert.equal(foreign.status, 403)
    assert.equal(foreign.headers.has('access-control-allow-origin'), false)
    await foreign.arrayBuffer()
  }
  const anonymous = await fetch(route, { method: 'POST', headers: { Origin: origin } })
  assert.equal(anonymous.status, 401)
  await anonymous.arrayBuffer()
})

test('local Vite invoice middleware isolates and forwards desktop downloads', async (t) => {
  const fetchClient = globalThis.fetch
  const temp = await mkdtemp(path.join(tmpdir(), 'gaoge-invoice-dev-test-'))
  const original = { key: process.env.INVOICE_DEV_KEY, appData: process.env.LOCALAPPDATA }
  process.env.INVOICE_DEV_KEY = '  TEST_DEV_NONCE  '
  process.env.LOCALAPPDATA = temp
  const receipts = []
  let reply
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    receipts.push({ url: String(url), ...options })
    return reply()
  })
  const plugin = invoiceDevPlugin()
  const stack = []
  plugin.configureServer({ config: { env: { VITE_GAOGE_CODEX_RELAY_ORIGINS: trustedOrigins } }, middlewares: { stack } })
  const { handle: handler } = stack[0]
  const server = createServer((req, res) => handler(req, res, () => {
    res.writeHead(404)
    res.end()
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const prefix = `/__gaoge-invoice-dev/${primaryHost}/api/v1/desktop/invoices/issued-7/service-list`
  const headers = { Origin: origin, Authorization: 'Bearer test-user-token', 'Content-Type': 'application/json' }
  function send(overrides = {}, route = prefix) {
    const method = overrides.method ?? 'POST'
    return fetchClient(origin + route, {
      method, headers: { ...headers, ...overrides.headers }, body: method === 'POST' ? overrides.body ?? '{"mode":"merged"}' : undefined,
    })
  }
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (original.key === undefined) delete process.env.INVOICE_DEV_KEY
    else process.env.INVOICE_DEV_KEY = original.key
    if (original.appData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = original.appData
    await rm(temp, { recursive: true, force: true })
  })

  assert.equal(plugin.apply, 'serve')
  await t.test('rejects foreign origins, non-loopback clients, invalid modes and missing credentials before contacting the helper', async () => {
    for (const [request, route, expected] of [
      [{ headers: { Origin: 'https://somewhere.invalid' } }, prefix, 403],
      [{ headers: { Origin: 'null' } }, prefix, 403],
      [{ method: 'OPTIONS' }, prefix, 405],
      [{ headers: { Authorization: 'Basic test' } }, prefix, 401],
      [{ body: '{"mode":"unknown"}' }, prefix, 400],
      [{ body: 'A'.repeat(2000) }, prefix, 400],
      [{}, prefix.replace(primaryHost, 'elsewhere.invalid'), 404],
      [{}, prefix.replace(primaryHost, `${primaryHost}.elsewhere.invalid`), 404],
      [{}, prefix.replace(primaryHost, `${primaryHost}:443`), 404],
      [{}, prefix.replace('issued-7', 'a%2Fb'), 400],
      [{}, prefix + '?target=elsewhere', 404],
    ]) {
      const res = await send(request, route)
      assert.equal(res.status, expected)
      assert.equal(res.headers.has('access-control-allow-origin'), false)
      await res.arrayBuffer()
    }
    const res = await new Promise(resolve => {
      let status
      handler({ url: prefix, socket: { remoteAddress: '192.0.2.1' }, headers: { host: new URL(origin).host, origin } }, {
        setHeader() {}, writeHead(code) { status = code }, end() { resolve(status) },
      }, () => assert.fail('local route should have been handled'))
    })
    assert.equal(res, 403)
    assert.equal(receipts.length, 0)
  })
  await t.test('forwards only generated headers and streams both document types unchanged', async () => {
    for (const [domain, mode, mime] of [
      [primaryHost, 'merged', 'application/pdf'], [backupHost, 'separate', 'application/zip'],
    ]) {
      const bytes = new Uint8Array([0x25, 0xff, 0, 0x0a, 0x81])
      reply = () => new Response(bytes, { headers: {
        'Content-Type': mime, 'Content-Disposition': 'attachment; filename="test-document"',
        'X-Invoice-Dev-Key': 'TEST_DEV_NONCE', 'Set-Cookie': 'ignored=yes',
      } })
      const res = await send({ headers: { 'X-Invoice-Api-Host': 'elsewhere.invalid', 'X-Invoice-Dev-Key': 'untrusted' },
        body: JSON.stringify({ mode, userId: 'ignored' }) }, prefix.replace(primaryHost, domain))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), mime)
      assert.equal(res.headers.get('content-disposition'), 'attachment; filename="test-document"')
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.equal(res.headers.has('x-invoice-dev-key'), false)
      assert.equal(res.headers.has('set-cookie'), false)
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes)
      const req = receipts.at(-1)
      assert.equal(req.url, 'http://127.0.0.1:4188/api/v1/desktop/invoices/issued-7/service-list')
      assert.equal(req.headers['X-Invoice-Api-Host'], domain)
      assert.equal(req.headers['X-Invoice-Dev-Key'], 'TEST_DEV_NONCE')
      assert.equal(req.headers.Authorization, headers.Authorization)
      assert.equal(req.redirect, 'error')
      assert.equal(req.body, JSON.stringify({ mode }))
    }
  })
  await t.test('preserves application errors, uses the local private key file, and reports an unavailable helper', async () => {
    delete process.env.INVOICE_DEV_KEY
    let res = await send()
    assert.equal(res.status, 503)
    assert.match((await res.json()).message, /助手尚未配置/)
    const keyDir = path.join(temp, 'GaogeFree', 'invoice-dev')
    await mkdir(keyDir, { recursive: true })
    await writeFile(path.join(keyDir, 'key'), '  TEST_FILE_KEY\n')
    reply = () => Response.json({ message: '原始发票不可识别', reason: 'INVOICE_SERVICE_LIST_RECOGNITION', token: 'secret' }, { status: 409 })
    res = await send()
    assert.equal(res.status, 409)
    assert.deepEqual(await res.json(), { message: '原始发票不可识别', reason: 'INVOICE_SERVICE_LIST_RECOGNITION' })
    assert.equal(receipts.at(-1).headers['X-Invoice-Dev-Key'], 'TEST_FILE_KEY')
    reply = () => { throw new TypeError('local helper unavailable') }
    res = await send()
    assert.equal(res.status, 502)
    assert.match((await res.json()).message, /开发助手.*4188/)
  })
})
