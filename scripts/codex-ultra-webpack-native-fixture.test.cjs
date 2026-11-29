const test = require('node:test')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { nativeFactoryRecord } = require('./codex-ultra-webpack-native-fixture.cjs')

function read(source) {
  const tree = ts.createSourceFile('native-fixture.js', 'const factories={' + source + '}', ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(tree.parseDiagnostics.length, 0)
  return tree.statements[0].declarationList.declarations[0].initializer.properties
    .map(member => nativeFactoryRecord(member, tree, tree.fileName))
}

test('native framework reader preserves method and parenthesized function bytes without executing them', () => {
  const sources = [
    'legacy(e,t,n){throw Error("must not execute")}',
    '"modern":((function(e,t,n){throw Error("must not execute")}))',
  ]
  const records = read(sources.join(','))
  assert.deepEqual(records.map(record => record.name), ['legacy', 'modern'])
  assert.deepEqual(records.map(record => record.source), sources)
  assert.ok(records.every(record => record.node.parameters.length === 3))
})

test('native framework reader refuses executable initializers, computed keys, accessors and arrows', () => {
  const records = read([
    'call:buildFactory()',
    '[sideEffect()]:function(){}',
    'get accessor(){throw Error("must not execute")}',
    'arrow:()=>{}',
    'tooMany:function(a,b,c,d){}',
  ].join(','))
  assert.deepEqual(records, [null, null, null, null, null])
})
