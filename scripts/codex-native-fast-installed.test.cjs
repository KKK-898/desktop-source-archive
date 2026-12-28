const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const vm = require('node:vm')
const asar = require('@electron/asar')
const ts = require('typescript')
const NativeModule = require('node:module')
const { installedFastRenderer } = require('./verify-codex-native-fast-installed.cjs')

const asarPath = process.env.CODEX_NATIVE_APP_ASAR
const rootDir = path.join(__dirname, '../src-tauri/src')
const rspackPath = path.join(rootDir, 'third_party/codex-plus-plus/native-fast-rspack.js')
const nativeModule = new NativeModule(rspackPath, module)
nativeModule._compile(fs.readFileSync(rspackPath, 'utf8'), rspackPath)
const rspack = nativeModule.exports

async function sha256(file) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function readFactories(packagePath) {
  const files = asar.listPackage(packagePath).map(file => file.replace(/^[\\/]/, ''))
    .filter(file => /webview[\\/]assets[\\/].*\.js$/.test(file))
  const variants = new Map()
  for (const file of files) {
    const source = asar.extractFile(packagePath, file).toString('utf8')
    if (!source.includes('readServiceTier') && !(source.includes('serviceTierAccess:') && source.includes('authMethod'))
      && !(source.includes('query.setData') && source.includes('personalAccessToken'))) continue
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    // Read factory dictionaries only; application factories are never executed.
    for (const statement of tree.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) continue
        for (const node of declaration.initializer.properties) {
          let factory = node
          if (ts.isPropertyAssignment(node)) {
            factory = node.initializer
            while (ts.isParenthesizedExpression(factory)) factory = factory.expression
          }
          if (!(ts.isMethodDeclaration(factory) || ts.isFunctionExpression(factory))
            || !factory.body || factory.parameters.length > 3) continue
          const key = node.name.getText(tree).replace(/^['"]|['"]$/g, '')
          // Keep the actual function shape used by Function.prototype.toString.
          // Converting a property function into a method would falsely certify
          // packages that the production factory planner cannot handle.
          const text = factory.getText(tree)
          if (!text.includes('readServiceTier') && !(text.includes('serviceTierAccess:') && text.includes('authMethod'))
            && !(text.includes('query.setData') && text.includes('personalAccessToken'))) continue
          if (!variants.has(key)) variants.set(key, new Map())
          variants.get(key).set(text, { key, source: text, file })
        }
      }
    }
  }
  return { factories: [...variants.values()].map(values => values.values().next().value),
    variants: [...variants.values()].flatMap(values => [...values.values()]) }
}

test('registered native ASAR matches and prepares all four Fast gates without executing application modules',
  { skip: !asarPath ? 'Set CODEX_NATIVE_APP_ASAR to the registered native installation for compatibility validation' : false },
  async t => {
    assert.ok(fs.existsSync(asarPath), 'The specified installed ASAR must exist')
    const before = await sha256(asarPath)
    const rendererPath = installedFastRenderer(asarPath)
    const rendererSha256 = rendererPath === asarPath ? before : await sha256(rendererPath)
    const { factories, variants } = readFactories(rendererPath)
    const html = asar.extractFile(rendererPath, path.join('webview', 'index.html')).toString('utf8')
    const scripts = [...html.matchAll(/<script[^>]*\bsrc="(\/assets\/[^"]+\.js)"/g)]
      .map(match => ({ src: `app://-${match[1]}` }))
    assert.ok(scripts.length, 'Native HTML must publish its actual module entries')
    const context = vm.createContext({ URL, TextEncoder, module: { exports: {} }, console })
    context.window = context
    context.location = new URL('app://-/index.html')
    context.document = { scripts }
    context.__GAOGE_OWNS_NATIVE_FAST_HELPER__ = true
    vm.runInContext(fs.readFileSync(rspackPath, 'utf8') + '\n'
      + fs.readFileSync(path.join(rootDir, 'third_party/codex-plus-plus/native-fast-unlock.js'), 'utf8')
      + '\n' + fs.readFileSync(path.join(rootDir, 'codex_native_fast_managed.js'), 'utf8')
      + '\n' + fs.readFileSync(path.join(rootDir, 'codex_native_fast_runtime.js'), 'utf8'), context)
    const runtime = context.installCodexNativeFastRuntime({ enabled: true, localApiConfigured: true })
    const planner = runtime.managed.usesSplitGraph(scripts) ? runtime.managed : rspack
    const planned = planner.planFactories(factories)
    assert.equal(planned.ok, true, JSON.stringify(planned.diagnostics))
    // Split renderers 26.1215 and 26.1218 differ by a compiler directive.
    // Test both against the same real module while rejecting unknown prologues.
    const owl = '"use owl ic1:1234s";'
    if (planner === runtime.managed && factories.some(item => item.source.includes(owl + 'try{if(!await '))) {
      const withPrologue = prologue => factories.map(item => ({
        ...item, source: item.source.replaceAll(owl + 'try{if(!await ', prologue + 'try{if(!await '),
      }))
      assert.equal(planner.planFactories(withPrologue('')).ok, true)
      assert.equal(planner.planFactories(withPrologue('unreviewed();')).ok, false)
      assert.ok(planned.factories.some(item => item.source.includes(owl + 'try{if(!await ')))
    }
    for (const name of ['ui-access', 'request-access', 'queue-default-access', 'queue-explicit-access']) {
      assert.equal(planned.diagnostics.matches[name], 1, `Actual installed package must contain one ${name}`)
    }
    // Rspack legitimately repeats a module in lazy chunks. Every distinct on-disk
    // variant must satisfy the same complete four-gate contract, whichever loads last.
    for (const variant of variants) {
      const input = factories.map(factory => factory.key === variant.key ? variant : factory)
      const checked = planner.planFactories(input)
      assert.equal(checked.ok, true, `${variant.file}: ${JSON.stringify(checked.diagnostics)}`)
      for (const factory of checked.factories) {
        if (factory.key === variant.key) new vm.Script(`({${factory.source}})`, { filename: variant.file })
      }
    }
    for (const factory of planned.factories) {
      new vm.Script(`({${factory.source}})`, { filename: `native-fast-${factory.key}.js` })
      const incomplete = factories.filter(item => item.key !== factory.key)
      assert.equal(planner.planFactories(incomplete).ok, false, 'A missing installed Fast factory must fail closed')
    }
    const result = await runtime.prepare({
      fetchText: async url => asar.extractFile(rendererPath, path.join('webview', new URL(url).pathname.slice(1))).toString('utf8'),
      readRspackFactories: async () => factories,
    })
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
    assert.equal(result.diagnostics.rewriters.fast, 'patched')
    assert.ok(result.modules.length >= 1)
    if (planner === runtime.managed) {
      assert.equal(result.delivery, 'local-rspack')
      assert.equal(result.modules.length, 1)
      const [{ url, patchedSource }] = result.modules
      assert.match(url, /^app:\/\/-\/assets\/\d+\.[a-f0-9]{10}\.js$/)
      const original = asar.extractFile(rendererPath, path.join('webview', new URL(url).pathname.slice(1))).toString('utf8')
      const chunkId = new URL(url).pathname.split('/').at(-1).split('.')[0]
      assert.ok(original.startsWith(`export const __rspack_esm_ids=[${chunkId}];export const __webpack_modules__={`),
        'The original registration ID must satisfy the native same-origin loader')
      assert.ok(patchedSource.startsWith(original + '\nexport const __rspack_esm_runtime = require => {'))
      assert.equal(runtime.installPrepared(result).diagnostics.reason, 'requires-local-rspack')
    }
    assert.ok(result.modules.some(item => item.patchedSource.includes('window.__codexPlusNativeFastCompiled="v1";')))
    for (const factory of planned.factories) {
      assert.ok(result.modules.some(item => item.patchedSource.includes(factory.source)),
        `The live preparation path must include the verified ${factory.key} factory`)
    }
    for (const item of result.modules) {
      const parsed = ts.createSourceFile(item.url, item.patchedSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      assert.equal(parsed.parseDiagnostics.length, 0, `Patched module must remain valid JavaScript: ${item.url}`)
    }
    assert.equal(runtime.status().ready, false, 'Preparation alone must never certify native execution')
    assert.equal(await sha256(asarPath), before, 'Read-only verification must leave the installed package unchanged')
    assert.equal(installedFastRenderer(asarPath), rendererPath)
    if (rendererPath !== asarPath) assert.equal(await sha256(rendererPath), rendererSha256)
    t.diagnostic(JSON.stringify({ asar: path.resolve(asarPath), sha256: before,
      rendererPath, rendererSha256, entryCount: scripts.length,
      matches: planned.diagnostics.matches, factoryVariants: variants.length, patchedFactories: planned.factories.map(item => item.key),
      preparedModules: result.modules.map(item => item.url), nativeExecuted: false }))
  })
