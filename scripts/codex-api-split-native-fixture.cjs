const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const asar = require('@electron/asar')
const ts = require('typescript')

const splitVersion = '26.1215.40051'
const contentOwner = version => version === '26.1111.21308' || version === splitVersion
const splitPath = packagePath => path.join(path.dirname(packagePath), 'webview.asar')
const digest = source => crypto.createHash('sha256').update(source).digest('hex')
const files = {common: '245081.214c9f7121', mode: '749749.fcffb33be0', ui: '979207.51aa01849c',
  login: '867815.fd41fdb7ba'}
const cache = new Map()

// Apart from the main entry, this version ships Rspack function expressions
// in a sibling archive. Only extract the explicitly named factories, never
// evaluate a bundle or start the installed app.
function chunk(packagePath, file) {
  const filename = path.join('webview', 'assets', file === 'base' ? '' : 'async', (file === 'base' ? '25888.2a17f609e4' : files[file] || file) + '.js')
  const key = JSON.stringify([packagePath, filename])
  if (cache.has(key)) return cache.get(key)
  const text = asar.extractFile(splitPath(packagePath), filename).toString()
  const tree = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const modules = new Map()
  const declarations = tree.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
  const registry = declarations.filter(d => d.name.getText() === '__webpack_modules__')
  assert.equal(registry.length, 1, 'installed renderer module registry')
  for (const prop of registry[0].initializer.properties) {
    if (ts.isMethodDeclaration(prop)) {
      const id = prop.name.text
      assert.ok(!modules.has(id), 'ambiguous renderer factory ' + id)
      modules.set(id, {id, tree, node:prop, source:prop.getText(), file:filename})
      continue
    }
    if (!ts.isPropertyAssignment(prop) || !ts.isParenthesizedExpression(prop.initializer)) continue
    const node = prop.initializer.expression, id = prop.name.text
    if (!ts.isFunctionExpression(node)) continue
    assert.ok(!modules.has(id), 'ambiguous renderer factory ' + id)
    modules.set(id, {id, tree, node, source: node.getText(), file: filename})
  }
  cache.set(key, modules)
  return modules
}
function reviewed(packagePath, file, id, expected) {
  const record = chunk(packagePath, file).get(id)
  assert.ok(record, 'missing native factory ' + id)
  assert.equal(digest(record.source), expected, 'unreviewed native factory ' + id)
  return record
}
function modeFactories(packagePath) {
  return [
    ['mode', 'qixt', 'ee269f8f90f0031c6a0caa6133de4c4d76079c1700c4834e1c15e0bec30cc662'],
    ['mode', 'r8WG', '2f196cc0912df049a69ea2df38e77cfaf3eeb13a89de5a6fc422757b066492bf'],
    ['common', 'CWeU', '80c6ca8f21d0ea893c54d832c9290c15608b8ac184d9d2358f65475e998107fe'],
    ['mode', 'OFP1', '55c32fcef40f18ab223d0a637504301435b8231fbc094bc53fb70de12bc6df34'],
    ['common', 'OMIV', '6247311f82030654e270388c5da3b79f16852e70dd5a7d62fa90e624e94ede7f'],
    ['mode', 'T8X0', 'add69cd9161d0e4c71c1aa1cbe94eb9b531d38f5937d6e76dd14594df7e52fa3'],
    ['mode', 'pasN', '0e6af91b70d499148f4c67e959a0a1e667678f6c61ef4b67b7512a6ccb80d2ac'],
    ['mode', 'jwbD', '76a91ea6e858d0f4802728395353825ea1a4c5decbbe7a95910348aab647185f'],
    ['ui', 'v2mk', '196c011f7428499f1bdbbbab4a07d1466cc50f68d78aa95c61b6888bc5cab73c'],
  ].map(args => reviewed(packagePath, ...args))
}
module.exports = {splitVersion, contentOwner, splitPath, digest, chunk, reviewed, modeFactories}
