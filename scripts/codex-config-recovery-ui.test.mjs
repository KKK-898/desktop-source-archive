import assert from 'node:assert/strict'
import test from 'node:test'
import { ensureCodexConfigurationReady } from '../src/codex-config-recovery.ts'
import { harness } from './codex-account-route-harness.mjs'

const issue = (recoveryKind = 'rebuild') => ({
  path: 'C:\\fixture\\.codex\\config.toml', fingerprint: 'fixture-fingerprint',
  line: 1, column: 3496, message: '配置语法错误', recoveryKind,
})
const valid = { valid: true, issues: [] }
const broken = (kind) => ({ valid: false, issues: [issue(kind)] })
const recovered = (strategy) => ({
  recovered: [{ path: issue().path, backupPath: `${issue().path}.broken.bak`, strategy }],
})

test('valid configuration proceeds without confirmation or recovery', async () => {
  const result = await ensureCodexConfigurationReady({
    checkCodexConfiguration: async () => valid,
    recoverCodexConfiguration: async () => assert.fail('No writes for valid configuration'),
  }, async () => assert.fail('No extra prompt for valid configuration'))
  assert.equal(result.ready, true)
  assert.deepEqual(result.recovered, [])
})

test('cancel leaves damaged configuration untouched and blocks continuation', async () => {
  const result = await ensureCodexConfigurationReady({
    checkCodexConfiguration: async () => broken(),
    recoverCodexConfiguration: async () => assert.fail('Cancellation must not recover'),
  }, async prompt => {
    assert.equal(prompt.confirmText, '备份并重建配置')
    assert.match(prompt.message, /MCP、插件和自定义设置将暂时停用/)
    assert.match(prompt.message, /认证文件和聊天记录会保留/)
    assert.match(prompt.details.join('\n'), /3496/)
    return false
  })
  assert.equal(result.ready, false)
})

for (const kind of ['known-repair', 'last-good', 'rebuild']) {
  test(`${kind} recovery requires confirmation, carries fingerprints and rechecks before continuation`, async () => {
    const calls = []
    const result = await ensureCodexConfigurationReady({
      checkCodexConfiguration: async () => {
        calls.push('check')
        return calls.length === 1 ? broken(kind) : valid
      },
      recoverCodexConfiguration: async request => {
        calls.push('recover')
        assert.deepEqual(request, {
          issues: [{ path: issue().path, fingerprint: issue().fingerprint }],
          rebuild: kind === 'rebuild',
        })
        return recovered(kind)
      },
    }, async prompt => {
      calls.push('confirm')
      assert.equal(prompt.confirmText, kind === 'rebuild' ? '备份并重建配置' : '备份并修复')
      return true
    })
    assert.deepEqual(calls, ['check', 'confirm', 'recover', 'check'])
    assert.equal(result.ready, true)
    assert.equal(result.recovered[0].backupPath, `${issue().path}.broken.bak`)
  })
}

for (const stage of ['check', 'recover', 'recheck']) {
  test(`${stage} failure stops the operation`, async () => {
    let reads = 0
    await assert.rejects(ensureCodexConfigurationReady({
      checkCodexConfiguration: async () => {
        reads += 1
        if (stage === 'check') throw Error('isolated read failure')
        return broken('known-repair')
      },
      recoverCodexConfiguration: async () => {
        if (stage === 'recover') throw Error('isolated backup failure')
        return recovered('known-repair')
      },
    }, async () => true), stage === 'recheck' ? /仍未通过检查/ : /isolated/)
    assert.equal(reads, stage === 'recheck' ? 2 : 1)
  })
}

test('missing native capability and inconsistent results fail closed', async () => {
  await assert.rejects(ensureCodexConfigurationReady(undefined, async () => true), /不支持/)
  await assert.rejects(ensureCodexConfigurationReady({
    checkCodexConfiguration: async () => ({ valid: false, issues: [] }),
    recoverCodexConfiguration: async () => assert.fail('Invalid response must not recover'),
  }, async () => true), /未能确认/)
})

test('production login cancellation prevents key preparation and configure commands', async () => {
  const h = harness({ api: { checkCodexConfiguration: async () => broken() } })
  h.state.confirmAction = async () => false
  await h.connectTool('codex', { forceApiMode: true })
  assert.equal(h.calls.some(([name]) => ['prepare-key', 'configure', 'restart'].includes(name)), false)
  assert.match(h.state.toolNotices.value.codex, /已取消/)
})

test('production login recovery rechecks before configuring and shows backup location', async () => {
  let reads = 0
  const h = harness({ api: {
    checkCodexConfiguration: async () => ++reads === 1 ? broken() : valid,
    recoverCodexConfiguration: async () => recovered('rebuild'),
  } })
  await h.connectTool('codex', { forceApiMode: true })
  assert.equal(reads, 2)
  assert.equal(h.calls.filter(([name]) => name === 'configure').length, 1)
  assert.ok(h.calls.some(([name, , settings]) => name === 'confirm' && settings.details?.some(line => line.includes('.broken.bak'))))
})

test('production login read failure never prepares a key or configures a route', async () => {
  const h = harness({ api: { checkCodexConfiguration: async () => { throw Error('configuration read failed') } } })
  await h.connectTool('codex', { forceApiMode: true })
  assert.equal(h.calls.some(([name]) => ['prepare-key', 'configure', 'restart'].includes(name)), false)
  assert.match(h.state.toolErrors.value.codex, /configuration read failed/)
})

test('restart after a configuration rebuild waits for a new login', async () => {
  let reads = 0
  const h = harness({ api: {
    checkCodexConfiguration: async () => ++reads === 1 ? broken() : valid,
    recoverCodexConfiguration: async () => recovered('rebuild'),
  } })
  await h.restartCodexForActivePage()
  assert.equal(h.calls.some(([name]) => name === 'restart'), false)
  assert.ok(h.calls.some(([name, text]) => name === 'confirm' && text.includes('重新点击“开始登录”')))
})

test('restart after a verified known repair can continue', async () => {
  let reads = 0
  const h = harness({ api: {
    checkCodexConfiguration: async () => ++reads === 1 ? broken('known-repair') : valid,
    recoverCodexConfiguration: async () => recovered('known-repair'),
  } })
  await h.restartCodexForActivePage()
  assert.equal(h.calls.filter(([name]) => name === 'restart').length, 1)
  const progress = h.calls.findIndex(([name]) => name === 'open-operation')
  const confirmation = h.calls.findIndex(([name, , settings]) => name === 'confirm' && settings.title === '修复 Codex 配置')
  assert.ok(confirmation >= 0 && progress > confirmation, 'Recovery confirmation must be visible before the blocking progress overlay')
})
