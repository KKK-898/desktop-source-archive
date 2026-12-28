// Test the installed graph and RPC selector with inert, in-memory endpoints.
// Source hashes and the framework dependency allowlist are checked before
// constructing any functions. No app entry or account factory is initialized.
const assert = require('node:assert/strict')
const asar = require('@electron/asar')
const path = require('node:path')
const vm = require('node:vm')
const { nativeWebpackFixture } = require('./codex-ultra-webpack-native-fixture.cjs')

function splitPluginFixture(packagePath) {
  const { framework, sources } = nativeWebpackFixture(packagePath, { pluginGraph: true })
  const archive = path.join(path.dirname(packagePath), 'webview.asar')
  const read = file => asar.extractFile(archive, path.join('webview', file)).toString()
  const entries = [...read('index.html').matchAll(/<script type="module" src="([^"]+)"/g)].map(match => match[1])
  const apps = entries.filter(file => read(file).includes('as __webpack_require__'))
  assert.deepEqual(apps, [entries.at(-1)])
  const context = vm.createContext({ window: {}, queueMicrotask, setTimeout, clearTimeout, AbortController, console })
  const compile = expression => vm.runInContext('(' + expression + ')', context, { timeout: 5000 })
  const factories = compile('{' + framework + ',' + Object.values(sources).join(',') + '}')
  const cache = Object.create(null)
  function load(id) {
    if (cache[id]) return cache[id].exports
    assert.notEqual(id, 'Mq9i', 'Account module initialization forbidden')
    assert.ok(Object.hasOwn(factories, id), 'Unreviewed native dependency ' + id)
    const target = { exports: {} }
    cache[id] = target
    factories[id](target, target.exports, load)
    return target.exports
  }
  Object.assign(load, {
    m: factories, c: cache, j: 348410, g: context, nmd: module => module,
    d(target, getters, constants) {
      for (const [key, get] of Object.entries(getters || {})) Object.defineProperty(target, key, { get, enumerable: true })
      for (const [key, value] of Object.entries(constants || {})) Object.defineProperty(target, key, { value, enumerable: true })
    },
    n: value => () => value,
  })
  const api = load('fsOb')
  const fixture = (id, exports) => { cache[id] = { exports } }
  fixture('FW28', { z: api.z })
  fixture('KQsa', { L: load('gMp2').v, b: api.b, i: load('Pv0t').i, A: load('Pv0t').A })
  const forbidden = () => { throw Error('Unexpected deferred RPC creation') }
  fixture('zi5V', { D9: forbidden })
  fixture('ZG9f', { A: forbidden })
  fixture('WSqI', { _: stack => { if (stack.hasError) throw stack.error } })
  for (const id of ['aPIw', 'Bi57', 'W72A', 'SpXA']) fixture(id, {})
  const appScope = load('K9HU').u
  const node = load('MixP').H({ scope: appScope })
  const scope = load('Tipu').G(appScope, new Map([[appScope.id, node]]), node)
  const connection = load('RwRR').M, navigation = load('NYDP').g, rpc = load('tR6j')
  const accessCounters = { get: 0, sub: 0, authSubscribe: 0 }
  let accountValue = Object.freeze({}), publish = null
  const accountSource = sources.Mq9i.match(/,g=(o\.A\(f\.u,.*?\}\));function T\(/)?.[1]
  assert.ok(accountSource)
  const accountSignal = compile('(o,f,T)=>' + accountSource)(load('KQsa'), load('K9HU'), () => ({
    read() { return accountValue },
    subscribe(next) { accessCounters.authSubscribe++; publish = next; return () => { publish = null } },
  }))
  fixture('Mq9i', { b: accountSignal })
  const cell = accountSignal.resolve(node, scope.chain, 'local')
  const subscribe = cell.subscribe.bind(cell), get = cell.get.bind(cell)
  cell.subscribe = cb => { accessCounters.sub++; return subscribe(cb) }
  cell.get = () => { accessCounters.get++; return get() }
  let unmount = subscribe(() => {})
  function resetAccessCounters() { Object.assign(accessCounters, { get: 0, sub: 0, authSubscribe: 0 }) }
  resetAccessCounters()
  // Keep the installed local-only plugin/list body and its RPC selector.
  const querySource = sources.Av0x.match(/queryFn:(async\(\{signal:i\}\)=>\{.*?\}),retry:/)?.[1]
  assert.match(querySource, /sendRequest\("plugin\/list".*marketplaceKinds:\["local"\]/)
  const query = compile('(a,n,e,t,r,u,f)=>' + querySource)
  async function queryLocal(roots) {
    const transforms = { V: value => value, z: markets => markets.flatMap(m => m.plugins), i: async value => value.plugins }
    const result = await query(rpc, scope, 'local', roots, {}, transforms, { w: signal => signal })({ signal: new AbortController().signal })
    return result
  }
  return {
    graph: true, module: { __webpack_require__: load }, scope, node, appScope, accountSignal, accessCounters,
    entries,
    anchors: { appEntry: apps[0], queryMethod: 'plugin/list', queryKind: 'local', moduleFactories: Object.keys(sources) },
    queryLocal, resetAccessCounters,
    setConnection: value => scope.set(connection, 'local', value),
    setNavigation: value => scope.set(navigation, value),
    setAccount(value) { accountValue = value; publish?.(value) },
    unmountAccount() { unmount?.(); unmount = null },
    restoreAccount() { if (!unmount) unmount = subscribe(() => {}) },
    unsafeImperativeRead: () => scope.get(accountSignal, 'local'),
  }
}

module.exports = { splitPluginFixture }
