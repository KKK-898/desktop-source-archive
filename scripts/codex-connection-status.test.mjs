import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { parse } from '@vue/compiler-sfc'
import { effectScope, nextTick, reactive, ref, watch } from 'vue'
import ts from 'typescript'

const component = readFileSync(new URL('../src/components/CodexConnectionStatus.vue', import.meta.url), 'utf8')
const setup = parse(component).descriptor.scriptSetup.content.replace(/^import .*$/gm, '')
const script = ts.transpileModule(setup + '\nglobalThis.view = { status, warning, restart }', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText
const flush = () => new Promise(resolve => setImmediate(resolve))

function mount(t, read) {
  let timer, now = 10000
  const events = [], listeners = new Map(), scope = effectScope()
  const props = reactive({ busy: false })
  const target = {
    addEventListener(name, callback) { listeners.set(name, callback) },
    removeEventListener(name) { listeners.delete(name) },
  }
  const document = { ...target, hidden: false }
  const context = vm.createContext({
    defineProps: () => props, defineEmits: () => (...args) => events.push(args),
    watch, ref, Date: { now: () => now }, document,
    window: {
      ...target, gaogeDesktop: { getCodexConnectionStatus: read },
      setTimeout(fn, delay) { timer = { fn, delay }; return 1 },
      clearTimeout() { timer = null },
    },
  })
  scope.run(() => vm.runInContext(script, context))
  t.after(() => scope.stop())
  return {
    props, events, document, listeners, view: context.view, stop: () => scope.stop(),
    async advance(ms) {
      now += ms
      assert.ok(timer)
      await timer.fn()
    },
  }
}

test('startup waits for the main page and reports the verified locale only after attachment', async t => {
  let state = { connected: false, reason: 'port-unavailable' }
  const h = mount(t, async () => state)
  await flush()
  assert.equal(h.view.warning.value, false)
  await h.advance(15000)
  assert.equal(h.view.restart.value, true)
  assert.match(h.view.status.value, /端口未连接/)
  state = { connected: false, reason: 'awaiting-main-page' }
  await h.advance(15000)
  assert.match(h.view.status.value, /未连接到.*主窗口/)
  assert.deepEqual(h.events, [])
  state = { connected: true, reason: 'connected', locale: 'applied' }
  await h.advance(15000)
  assert.equal(h.view.restart.value, false)
  assert.match(h.view.status.value, /中文界面已生效/)
  assert.deepEqual(h.events, [['locale', 'applied']])
})

test('a disconnected bridge recovers without claiming readiness from stale page markers', async t => {
  let state = { connected: false, reason: 'awaiting-bridge' }
  const h = mount(t, async () => state)
  await flush()
  assert.match(h.view.status.value, /正在恢复增强连接/)
  assert.equal(h.view.restart.value, false)
  await h.advance(15000)
  assert.equal(h.view.warning.value, true)
  assert.deepEqual(h.events, [])
  state = { connected: true, reason: 'connected', locale: 'applied' }
  await h.advance(5000)
  assert.equal(h.view.warning.value, false)
  assert.equal(h.view.restart.value, false)
  assert.deepEqual(h.events, [['locale', 'applied']])
})

test('a previous launch cannot report success over a restart, hidden pages pause and unmount removes listeners', async t => {
  let finish, reads = 0
  const h = mount(t, () => ++reads === 1 ? new Promise(resolve => { finish = resolve })
    : Promise.resolve({ connected: true, reason: 'connected', locale: 'unsupported' }))
  h.props.busy = true
  await nextTick()
  finish({ connected: true, reason: 'connected', locale: 'applied' })
  await flush()
  assert.equal(h.view.status.value, '')
  assert.deepEqual(h.events, [])
  h.document.hidden = true
  h.props.busy = false
  await nextTick()
  assert.equal(reads, 1)
  h.document.hidden = false
  await h.listeners.get('visibilitychange')()
  assert.equal(h.view.warning.value, true)
  assert.equal(h.view.restart.value, false)
  assert.deepEqual(h.events, [['locale', 'unsupported']])
  h.stop()
  assert.equal(h.listeners.size, 0)
})
