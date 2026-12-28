const assert = require('node:assert/strict')
const asar = require('@electron/asar')
const ts = require('typescript')
const crypto = require('node:crypto')
const path = require('node:path')

const digest = sources => crypto.createHash('sha256').update(sources.join('\n')).digest('hex')
// The split renderer uses a graph-backed Maitai store. Pin all 170 framework
// factories together, including React, QueryObserver and the scope providers.
// A new or changed dependency fails before any browser module can be served.
const graphDigest = 'a1418b130a5968599db2be4b91655ac000f5c544378313c0c9abf313c7f72bb8'
const graphProfile = { id: '26.1215', initial: 'j44z', roots: ['PsLZ', 'V69c', 'YgBJ', 'RqCy'],
  queryFamily: ['RqCy', 'O'], querySignal: ['RqCy', 'R'], hooks: 'RqCy',
  scopeProvider: ['RqCy', 'U'], queryProvider: ['RqCy', 'u'], preload: [], config: 'OeLR' }
const currentProfile = { id: '26.1218', initial: 'auBd', roots: ['PsLZ', 'V69c', 'YgBJ', 'fsOb'],
  queryFamily: ['fsOb', 'O'], querySignal: ['fsOb', 'R'], hooks: 'fsOb',
  scopeProvider: ['fsOb', 'U'], queryProvider: ['fsOb', 'u'], preload: [], config: 'bSBZ' }

// Reviewed framework/library closures in Codex 26.1029 and 26.1103. This is a
// fail-closed test fixture, not a general application loader. App services,
// account/configuration modules and entry-point initialization never execute.
const REVIEWED_FRAMEWORK_MODULES = new Set(`
zd8w Vlts i5yi VI8C dQL9 v7qY Ji1y suje D7Ms pEZk OtRH MtYY rbzn NxBK wYVE H4sS
HY2m uyLo wo6g OLOS slNz UKIm tyzk KoFQ ouEa HkKI hffr AvFJ GNwQ WWxl CmCo m5TT
PKjX wFEO eWn8 PXpJ fkEy xN7e m4Vs J6iR mDo6 PSDF UQAX jwtq Nmf8 U1Tb mCuz
hAFu suf3 CdjL LSsK LzIw fFdy kLiV BpNn ABep eKDk QosV F0CT zkmK bwyg SZCv
Ve3J L4cL abry cau8 uzPr JE8D sxKQ ve0d CXex CGTi w98s NAev hCNp cS8C hYZP
jWAU JLNC v6oU E6vh wtZd V9Lw P7Ri Iacu J8sO bvKR Pv3y mYlt P7Gl twa1 SOJZ
CdkZ jWwv fg36 DIYO sf24 tmmH V0J1 qAzV SYbL nipp ERw3 bXyS KznM XybT ox4N
qhfT WSER wJFE dkBO a4K9 NAcE zfmw wJbZ ULic bXyr KHZ6 JiDQ DGeF PbN4 xU3W
bGpk HORo DiaP tOqE qlZC E3aD Plwd hqyJ jato Ziic X1EY BqFM j39m FoIM S24d
SbMF j6bk axJ9 hKWB iQiC FcqJ wNyR k7fB Gk2I LTmb OjgC ulIE wkhw Sv71 SOuP
w0ay mmUB y5DF iwK1 vMlG zTeN
`.trim().split(/\s+/))
// 26.1111 subscription/effect bridges were reviewed in full: only finite
// framework imports, WeakMap/Map bookkeeping and deferred callbacks. No app
// services, account state, network, storage or dynamic evaluation. These two
// mutually dependent additions are pinned by exact factory digest, not merely ID.
const REVIEWED_261111_MODULES = {
  "XNFm": "5e25c82868dc906ed462cc99fc84dee3a4aeae6ac2c5a5bace1dae8f556f27ea",
  "oFsh": "a40827c2eb828f362ec24de6c32d81ffa4c115199e19219dd3982e4fbbc07466"
}
const FRAMEWORK_ROOTS = ['zd8w', 'i5yi', 'suje', 'tyzk', 'hffr', 'UQAX', 'jwtq']
// The 26.1103 Maitai bundle consolidates query construction, React hooks and
// providers into zTeN. iwK1 tracks query snapshots; vMlG only exports Symbols.
// Each profile keeps a reviewed, finite framework closure and an application
// factory used as provenance only. No application factory is initialized.
const FRAMEWORK_PROFILES = [
  { id: '26.1029', initial: 'WL4f', roots: ['U1Tb', 'fFdy', 'kLiV', 'bwyg', 'BpNn', 'y5DF'],
    queryFamily: ['U1Tb', 'v'], querySignal: ['fFdy', 'R'], hooks: 'kLiV',
    scopeProvider: ['bwyg', 'U'], queryProvider: ['BpNn', 'F'], preload: ['y5DF'] },
  { id: '26.1103', initial: 'j44z', roots: ['zTeN'],
    queryFamily: ['zTeN', 'vU'], querySignal: ['zTeN', 'RD'], hooks: 'zTeN',
    scopeProvider: ['zTeN', 'Ui'], queryProvider: ['zTeN', 'FU'], preload: [], config: 'OeLR' },
]
const forbiddenGlobals = new Set(['localStorage', 'sessionStorage', 'indexedDB', 'WebSocket', 'XMLHttpRequest'])

// Keep the returned reader outside the extraction scope: an in-scope closure
// also retains moduleSource/include and their complete native TypeScript ASTs.
// The isolated browser needs only this one reviewed payload, not those trees.
function payloadReader(appName, payload) {
  return name => name === appName ? payload : null
}

// Rspack 26.1120 also emits `id:(function(...) {...})` members. Read the
// function AST directly; do not evaluate initializers or convert their bytes.
function nativeFactoryRecord(member, tree, file) {
  if (!ts.isMethodDeclaration(member) && !ts.isPropertyAssignment(member)) return null
  if (ts.isComputedPropertyName(member.name)) return null
  let node = ts.isMethodDeclaration(member) ? member : member.initializer
  while (ts.isParenthesizedExpression(node)) node = node.expression
  if (!ts.isMethodDeclaration(node) && !ts.isFunctionExpression(node)) return null
  if (!node.body || node.parameters.length > 3) return null
  const name = member.name.getText(tree).replace(/^['"]|['"]$/g, '')
  return { name, source: member.getText(tree), node, tree, file }
}

function nativeWebpackFixture(packagePath, { pluginGraph = false } = {}) {
  const split = !asar.listPackage(packagePath).some(file => /webview[\\/]assets[\\/].*\.js$/.test(file))
  if (split) {
    const metadata = JSON.parse(asar.extractFile(packagePath, 'package.json').toString())
    assert.equal(metadata.name, 'openai-codex-electron', 'Expected an installed Codex app archive')
    packagePath = path.join(path.dirname(packagePath), 'webview.asar')
  }
  const files = asar.listPackage(packagePath).map(file => file.replace(/^[\\/]/, ''))
    .filter(file => /webview[\\/]assets[\\/].*\.js$/.test(file))
  const sourceFiles = files.map(file => ({ file, source: asar.extractFile(packagePath, file).toString() }))
  const modules = new Map(), parsed = new Set()
  function moduleSource(id, optional = false) {
    if (modules.has(id)) return modules.get(id)
    for (const { file, source } of sourceFiles) {
      if (parsed.has(file) || !new RegExp(`(?:^|[,{])\\s*(?:${id}|"${id}"|'${id}')\\s*[(:]`).test(source)) continue
      parsed.add(file)
      const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      // Read module dictionaries only. Never eval a full chunk/entry and never
      // traverse unrelated nested object methods as candidate module factories.
      for (const statement of tree.statements) {
        if (!ts.isVariableStatement(statement)) continue
        for (const declaration of statement.declarationList.declarations) {
          if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) continue
          for (const member of declaration.initializer.properties) {
            const record = nativeFactoryRecord(member, tree, file)
            if (record && !modules.has(record.name)) modules.set(record.name, record)
          }
        }
      }
      if (modules.has(id)) return modules.get(id)
    }
    if (optional) return null
    throw new Error(`Installed webpack module ${id} was not found; this package requires fixture review`)
  }
  const profiles = (split ? [graphProfile, currentProfile] : FRAMEWORK_PROFILES).map(profile => ({ profile, initial: moduleSource(profile.initial, true) }))
    .filter(candidate => candidate.initial)
  assert.equal(profiles.length, 1, 'Installed webpack query ownership requires one reviewed framework profile')
  const { profile, initial } = profiles[0]
  const current = profile === currentProfile
  const closure = new Map(), loaderProperties = new Set()
  function include(id) {
    if (closure.has(id)) return
    if (!split) assert.ok(REVIEWED_FRAMEWORK_MODULES.has(id) || Object.hasOwn(REVIEWED_261111_MODULES, id), `Unreviewed framework dependency ${id}; refusing application initialization`)
    const record = moduleSource(id)
    if (Object.hasOwn(REVIEWED_261111_MODULES, id)) {
      assert.equal(crypto.createHash('sha256').update(record.source).digest('hex'), REVIEWED_261111_MODULES[id],
        `Reviewed subscription bridge ${id} changed; refusing native initialization`)
    }
    closure.set(id, record)
    const requireName = record.node.parameters[2]?.name.getText(record.tree)
    const dependencies = new Set()
    function inspect(node, nestedFunction = false) {
      if (ts.isCallExpression(node)) {
        if (!nestedFunction && requireName && ts.isIdentifier(node.expression) && node.expression.text === requireName) {
          assert.equal(node.arguments.length, 1, `Unexpected native require arguments in ${id}`)
          assert.ok(ts.isStringLiteral(node.arguments[0]), `Dynamic native require in ${id} is forbidden`)
          dependencies.add(node.arguments[0].text)
        }
        const lodashGlobalFallback = id === (current ? 'yS1p' : 'E6vh') && ts.isIdentifier(node.expression)
          && node.expression.text === 'Function' && node.arguments.length === 1
          && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'return this';
        if (!lodashGlobalFallback && ts.isIdentifier(node.expression) && ['fetch', 'eval', 'Function'].includes(node.expression.text)) {
          throw new Error(`Unexpected global side-effect call ${node.expression.text} in framework ${id}`)
        }
      }
      if (!nestedFunction && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === requireName) {
        loaderProperties.add(node.name.text)
      }
      // Jotai's reviewed utility only probes the storage API during import;
      // the isolated browser module denies access before native initialization.
      if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)
          && !(id === 'WWxl' && node.text === 'localStorage')) {
        throw new Error(`Unexpected native data/network surface ${node.text} in framework ${id}`)
      }
      ts.forEachChild(node, child => inspect(child, nestedFunction || ts.isFunctionLike(child)))
    }
    inspect(record.node.body)
    for (const dependency of dependencies) include(dependency)
  }
  ;(split ? profile.roots : [...FRAMEWORK_ROOTS, ...profile.roots]).forEach(include)
  if (split) {
    assert.equal(digest([...closure.keys()].sort().map(id => closure.get(id).source)),
      current ? 'bdd215e8f9401c48c44da23965bf20aa3233b95e26792b7b2b386e516f97d06a' : graphDigest,
      'Unreviewed native graph dependencies, refusing framework initialization')
  }
  const implementedProperties = new Set(['d', 'n', 'o', 'r', 'j', 'g', 'nmd'])
  for (const property of loaderProperties) assert.ok(implementedProperties.has(property), `Unreviewed webpack loader helper ${property}`)
  if (pluginGraph) {
    assert.ok(current, 'The plugin graph requires the reviewed 26.1218 framework')
    const ids = ['K9HU','RwRR','Mq9i','NYDP','Tipu','VcGF','NfLf','u9rQ','mwjS','KQsa','Av0x','tR6j','gMp2','FW28','ot2V','Pv0t']
    const sources = Object.fromEntries(ids.map(id => [id, moduleSource(id).source]))
    assert.equal(digest(Object.values(sources)), '70490ac24af6ca33a7700122b7f4fb72fb4b3e42b81c6c69b12f940f4d8ad37d')
    return { sources, framework: [...closure.values()].map(record => record.source).join(',\n') }
  }

  const initialSource = initial.source
  const [filter, validator, efforts, key, optional] = current ? ['dRs3', 'bmEQ', 'xeNu', 'RZom', 'NnBx']
    : ['Xvtr', 'FQih', 'dl1g', 'Q4dB', 's7KD']
  const bridge = current ? 'YXr0' : 'wCOm'
  const modelFilterSource = moduleSource(filter).source
  const configHelperSource = profile.config ? moduleSource(profile.config).source : undefined
  const configBridgeSource = profile.config ? moduleSource(bridge).source : undefined
  const graphSources = split ? Object.fromEntries([profile.initial, filter, bridge, profile.config, validator, efforts, key, optional]
    .map(id => [id, moduleSource(id).source])) : null
  if (split) {
    assert.equal(digest(Object.values(graphSources)), current ? 'd114a09d8ebbb44c9098173e1f1dcfb7024de45cd96fcdb4f2483d2e441ca7a7'
      : 'e79894d89cfbad4420222efa3aeb8c923a08f05b4ab4d93a1cef87ac676dfa79',
      'Unreviewed native graph query, filter, route helpers or effort enumeration')
    // Only the pure filter, validator, enumeration and query-key helpers
    // execute. Configuration bridges and the app query factory stay inert.
    for (const id of [filter, validator, efforts, key, optional]) closure.set(id, moduleSource(id))
  }
  const bindings = split ? `
const React = requireNative('PsLZ'), ReactDOM = requireNative('V69c');
const QueryClient = requireNative('YgBJ').E, api = requireNative('${profile.hooks}');
const scope = api.z, signal = (token, value) => api.E(token, graph => graph.signal$(null, value));
const derived = api.l, family = (token, read) => api.Q(token, (graph, key, context) =>
  graph.derived$(null, () => read(key, context)));
export const graphFamily = api.T;
export const graphHelpers = { filter: requireNative('${filter}'), key: requireNative('${key}'), optional: requireNative('${optional}') };
export const registerQuery = query => { cache['${profile.initial}'].exports.z = query; };
` : `
const React = requireNative('zd8w');
const ReactDOM = requireNative('i5yi');
const scope = requireNative('tyzk').z;
const signal = requireNative('hffr').v;
const derived = requireNative('UQAX').u;
const family = requireNative('jwtq').i1;
const QueryClient = requireNative('suje').E;
`
  // Exercise the actual split document and runtime source in discovery.
  // Only the isolated framework module is ever imported by the browser.
  let appName = 'assets/348410.synthetic.js', entrySources
  if (split) {
    const html = asar.extractFile(packagePath, path.join('webview', 'index.html')).toString()
    const tags = Array.from(html.matchAll(/<script type="module" src="\/(assets\/[\w.-]+\.js)">/g), match => match[1])
    assert.equal(tags.length, (html.match(/<script type="module"/g) || []).length)
    assert.equal(new Set(tags).size, tags.length)
    entrySources = Object.fromEntries(tags.map(tag => [tag, asar.extractFile(packagePath, path.join('webview', tag)).toString()]))
    const entries = tags.filter(tag => /\bas\s+__webpack_require__\b/.test(entrySources[tag]))
    assert.equal(entries.length, 1, 'Expected one installed Rspack entry')
    appName = entries[0]
  }
  const browserModule = `// Isolated installed-package framework exports; no application entry code.\n
const modules = {${[...closure.values()].map(record => record.source).join(',\n')},${initialSource}};
// Model the installed Rspack entry signature without starting its application.
const __fuel_runtimeChunk = { __rspack_esm_ids: [348410], __webpack_modules__: modules };
void __fuel_runtimeChunk.__rspack_esm_ids; void __fuel_runtimeChunk.__webpack_modules__;
const cache = Object.create(null);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
function requireNative(id) {
  if (own(cache, id)) return cache[id].exports;
  if (!own(modules, id)) throw new Error('Native test attempted an unreviewed module: ' + id);
  const module = { exports: {} };
  cache[id] = module;
  try { modules[id](module, module.exports, requireNative); }
  catch (error) { delete cache[id]; throw error; }
  return module.exports;
}
requireNative.m = modules;
requireNative.c = cache;
requireNative.j = 348410;
requireNative.g = globalThis;
requireNative.o = own;
requireNative.nmd = module => { module.paths = []; module.children ||= []; return module; };
requireNative.d = (exports, getters, values) => {
  for (const key in getters) if (!own(exports, key)) Object.defineProperty(exports, key, { enumerable: true, get: getters[key] });
  if (values) for (const key in values) if (!own(exports, key)) Object.defineProperty(exports, key, { enumerable: true, value: values[key] });
};
requireNative.r = exports => { Object.defineProperty(exports, '__esModule', { value: true }); Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' }); };
requireNative.n = value => { const getter = value && value.__esModule ? () => value.default : () => value; requireNative.d(getter, { a: () => getter }); return getter; };
// This origin is test-only, but deny even empty storage to native probes.
Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Native fixture storage is disabled'); } });
${bindings}
const queryFamily = requireNative('${profile.queryFamily[0]}').${profile.queryFamily[1]};
${profile.preload.map(id => `requireNative('${id}');`).join('\n')}
// Retain real application factory provenance for discovery, but never execute it.
cache[${JSON.stringify(profile.initial)}] = { exports: {} };
const querySignal = requireNative('${profile.querySignal[0]}').${profile.querySignal[1]};
const hooks = requireNative('${profile.hooks}');
const ScopeProvider = requireNative('${profile.scopeProvider[0]}').${profile.scopeProvider[1]};
const QueryProvider = requireNative('${profile.queryProvider[0]}').${profile.queryProvider[1]};
const initialized = () => {}; // Legacy adapter call: these modules initialize on require above.
export { requireNative as __webpack_require__, initialized as __fuel_uln, initialized as __fuel_queryInit,
  scope as __fuel_lun, signal as __fuel_Bln, derived as __fuel_Pln, family as __fuel_Aln,
  queryFamily as __fuel_queryFamily, querySignal as __fuel_querySignal,
  QueryClient as __fuel_queryClient, ScopeProvider as __fuel_vln, QueryProvider as __fuel_queryProvider };
export const __fuel_react = () => React;
export const __fuel_client = () => ReactDOM;
export const __fuel_fln = hooks.${split ? 'g' : 'gh'};
export const __fuel_hln = hooks.${split ? 'i' : '_U'};
export const __fuel__ln = hooks.${split ? 'y' : 'Ul'};
`
  const payload = Buffer.from(browserModule)
  const moduleIds = [...closure.keys()]
  // All safety/provenance checks above have completed. No AST or complete
  // extracted chunk is part of the returned fixture or a later browser read.
  modules.clear()
  closure.clear()
  parsed.clear()
  sourceFiles.length = 0
  return {
    appName, format: 'webpack', profile: profile.id, initialSource, modelFilterSource, configHelperSource, configBridgeSource,
    moduleIds, graphSources, entrySources,
    read: payloadReader(appName, payload),
  }
}

module.exports = { nativeWebpackFixture, nativeFactoryRecord }
