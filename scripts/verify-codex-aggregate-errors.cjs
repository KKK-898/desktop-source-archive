// Native app-server -> Rust aggregate forwarder -> loopback fixture. No real accounts.
// Run with CODEX_TEST_BINARY and GAOGE_HISTORY_TEST_EXE (the Rust lib test executable).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { catalog, launch, model, serve } = require('./verify-codex-conversation-recovery.cjs')

const proxyTest = 'tests::response_compat_http_regressions::native_tool_recovery_proxy'
const key = 'synthetic-only'
const cases = [
  { name: 'RATE', status: 429, reason: 'per-minute limit reached', retry: 7 },
  { name: 'GATEWAY', status: 502, reason: 'upstream worker unavailable' },
  { name: 'INTERRUPTED' },
  { name: 'SSE_ERROR', reason: 'stream rejected by provider' },
]

function isolatedEnv(root, home, upstream) {
  // Whitelist system paths only. Do not inherit auth, account or endpoint overrides.
  const env = {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    CODEX_HOME: home, CODEX_SQLITE_HOME: home, SQLITE_HOME: home, OTEL_SDK_DISABLED: 'true',
    GIT_CEILING_DIRECTORIES: path.dirname(root),
    GAOGE_CONVERSATION_TEST_KEY: key, GAOGE_SYNTHETIC_HISTORY_HOME: home,
    GAOGE_SYNTHETIC_UPSTREAM: upstream, NO_PROXY: '127.0.0.1,localhost,::1',
  }
  for (const name of ['SystemRoot', 'WINDIR', 'ComSpec', 'Path', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[name] = 'http://' + upstream
  return env
}

function writeConfig(home, port) {
  const models = path.join(home, 'models.json')
  fs.writeFileSync(models, JSON.stringify(catalog()))
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "custom"', 'model = ' + JSON.stringify(model),
    'project_root_markers = [".codex"]',
    'model_catalog_json = ' + JSON.stringify(models.replaceAll('\\', '/')),
    'cli_auth_credentials_store = "file"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
    '[analytics]', 'enabled = false', '[model_providers.custom]', 'name = "Isolated diagnostics"',
    'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"',
    'env_key = "GAOGE_CONVERSATION_TEST_KEY"', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'))
}

function respond(res, current, index) {
  if (current.status) {
    const headers = { 'content-type': 'application/json' }
    if (current.retry) headers['retry-after'] = String(current.retry)
    res.writeHead(current.status, headers)
    res.end(JSON.stringify({ error: { message: current.reason, debug: 'private-marker', credential: key } }))
  } else if (current.name === 'INTERRUPTED') {
    // Deliver a valid partial answer, then EOF midway through another SSE frame.
    serve(res, index, true)
    res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"private-marker')
  } else if (current.name === 'SSE_ERROR') {
    const error = { code: 'upstream_error', message: current.reason, debug: 'private-marker' }
    const event = { type: 'response.failed', response: { id: 'resp_failed', status: 'failed', output: [], error } }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('event: response.failed\ndata: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n')
  } else {
    serve(res, index, false)
  }
}

function shutdownProxy(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/__shutdown', method: 'POST', agent: false,
      headers: { authorization: 'Bearer ' + key, 'content-length': 2 },
      signal: AbortSignal.timeout(5000),
    }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('error', reject)
      res.on('end', () => {
        if (res.statusCode !== 200) reject(new Error('Failed to stop Rust forwarder'))
        else resolve(body)
      })
    })
    req.on('error', reject)
    req.end('{}')
  })
}

async function main() {
  const codex = process.argv[2] || process.env.CODEX_TEST_BINARY
  const testExe = process.env.GAOGE_HISTORY_TEST_EXE
  assert.ok(codex && testExe, 'Provide CODEX_TEST_BINARY or argument, and GAOGE_HISTORY_TEST_EXE')
  for (const file of [codex, testExe]) assert.ok(fs.statSync(file).isFile(), file)
  const parent = path.resolve(__dirname, '../src-tauri/target/conversation-verification')
  fs.mkdirSync(parent, { recursive: true })
  const root = fs.mkdtempSync(path.join(parent, 'aggregate-errors-'))
  const home = path.join(root, '.codex')
  const received = []
  let session, proxy, exited, current, mockError
  let proxyLog = '', blockedExternalRequests = 0
  const server = http.createServer(async (req, res) => {
    if (/^https?:/i.test(req.url)) { blockedExternalRequests++; res.writeHead(403); res.end(); return }
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/responses')
      assert.equal(req.headers.authorization, 'Bearer ' + key)
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(body.model, model)
      const users = body.input.filter(item => item.role === 'user')
      const name = users.at(-1).content[0].text
      received.push(name)
      assert.equal(name, current.name)
      assert.ok(users.some(item => item.content[0].text === 'BASE'), 'Lost earlier conversation context')
      respond(res, current, received.length)
    } catch (error) {
      mockError = error
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  server.on('connect', (_, socket) => { blockedExternalRequests++; socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  const waitFor = async (read, label) => {
    const end = Date.now() + 25000
    while (Date.now() < end) {
      if (mockError) throw mockError
      if (proxy.exitCode !== null || !proxy.pid) throw new Error('Proxy exited early: ' + proxyLog)
      const result = read()
      if (result) return result
      await delay(25)
    }
    throw new Error('Timed out waiting for ' + label + '\n' + proxyLog + '\n' + (session?.stderr() || ''))
  }
  try {
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(home, 'gaoge-synthetic-history-fixture'), key)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const env = isolatedEnv(root, home, '127.0.0.1:' + server.address().port)
    proxy = spawn(path.resolve(testExe), ['--exact', proxyTest, '--ignored', '--nocapture', '--test-threads=1'],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    exited = new Promise(resolve => {
      proxy.once('exit', resolve)
      proxy.once('error', error => { proxyLog += error.message; resolve(-1) })
    })
    for (const pipe of [proxy.stdout, proxy.stderr]) pipe.on('data', data => { proxyLog = (proxyLog + data).slice(-8000) })
    const readyFile = path.join(home, 'gaoge-test-proxy.json')
    const port = await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(readyFile, 'utf8')).port } catch { return null }
    }, 'Rust forwarder')
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== server.address().port)
    writeConfig(home, port)
    session = await launch(path.resolve(codex), root, env)
    const { thread } = await session.call('thread/start', {
      model, modelProvider: 'custom', cwd: root, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
    })
    const turn = async (step, expected) => {
      current = step
      const before = received.length
      const { turn: started } = await session.call('turn/start', {
        threadId: thread.id, model, effort: 'medium', input: [{ type: 'text', text: step.name }],
      })
      const done = await waitFor(() => session.notifications.find(n =>
        n.method === 'turn/completed' && n.params.turn.id === started.id)?.params.turn, step.name)
      assert.equal(done.status, expected, JSON.stringify(done.error))
      assert.deepEqual(received.slice(before), [step.name], 'Expected exactly one upstream request per turn')
      return done.error?.message || ''
    }
    await turn({ name: 'BASE' }, 'completed')
    const messages = {}
    for (const step of cases) {
      const message = await turn(step, 'failed')
      for (const term of ['Synthetic', model, step.reason, step.status && String(step.status)].filter(Boolean)) {
        assert.ok(message.includes(term), 'Missing ' + term + ' in ' + message)
      }
      if (step.retry) assert.match(message, new RegExp(step.retry + '\\s*秒'))
      assert.doesNotMatch(message, /127\.0\.0\.1|localhost|synthetic-only|private-marker/)
      messages[step.name] = message
      await turn({ name: 'CONTINUE_' + step.name }, 'completed')
    }
    assert.equal(session.serverRequests.length, 0)
    const cli = session.initialized.userAgent
    await session.close()
    session = null
    const shutdown = JSON.parse(await shutdownProxy(port))
    assert.equal(shutdown.forwarded, received.length)
    assert.equal(await Promise.race([exited, delay(5000, -1, { ref: false })]), 0, proxyLog)
    console.log(JSON.stringify({ cli, requests: received.length,
      oneRequestPerTurn: true, recoveredOnSameThread: true, blockedExternalRequests, messages }))
  } finally {
    await session?.close()
    if (proxy?.pid && proxy.exitCode === null) {
      proxy.kill()
      await Promise.race([exited, delay(2000)])
    }
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(parent))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
