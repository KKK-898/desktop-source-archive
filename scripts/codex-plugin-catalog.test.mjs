import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { localizePlugin, inferPluginCategory, PLUGIN_CATEGORIES } from '../src/codex-plugin-catalog.ts'

const catalog = JSON.parse(await readFile(new URL('../src/data/plugin-catalog.zh-CN.json', import.meta.url), 'utf8'))
const superdesign = {
  id: 'plugins_6a56fb5f5ea481918f9a87c2d13f0b7c', name: 'superdesign', displayName: '01 Superdesign',
  description: 'Superdesign adds a design skill to ChatGPT for web UI, presentations, and graphics.',
  tags: ['design', 'ui-design', 'web-design', 'landing-pages', 'dashboards', 'wireframes', 'mockups', 'prototyping', 'design-systems', 'branding', 'graphics', 'posters', 'presentations', 'slide-decks', 'image-generation', 'infinite-canvas', 'design-drafts'],
}

test('verified translations preserve the original plugin identity and source data', () => {
  const original = structuredClone(superdesign)
  const result = localizePlugin(superdesign, 'public')
  assert.equal(result.title, '超级设计')
  assert.equal(result.category, 'design')
  assert.equal(result.translated, true)
  assert.equal(result.originalName, '01 Superdesign')
  assert.match(result.description, /设计/)
  assert.deepEqual(superdesign, original)
})

test('new identities, unknown sources and changed upstream copy never inherit a stale translation', () => {
  for (const [plugin, source] of [
    [{ ...superdesign, id: 'another-publisher' }, 'public'],
    [superdesign, 'unverified-source'],
    [{ ...superdesign, description: 'Completely different functionality.' }, 'public'],
    [{ ...superdesign, description: '画像と動画を生成します。' }, 'public'],
    [{ ...superdesign, name: 'different-plugin' }, 'public'],
  ]) {
    const result = localizePlugin(plugin, source)
    assert.equal(result.translated, false)
    assert.equal(result.originalName, plugin.displayName)
    assert.match(result.description, /查看原文/)
  }
})

test('new plugins receive useful categories without substring matches inside unrelated words', () => {
  const plugin = (name, description, tags = []) => ({ id: 'new', name, displayName: name, description, tags })
  assert.equal(inferPluginCategory(plugin('secret-manager', 'Manage passwords and encrypted credentials.')), 'security')
  assert.equal(inferPluginCategory(plugin('video-transcription', 'Convert speech recordings to text.')), 'media')
  assert.equal(inferPluginCategory(plugin('translation', 'Translate documents into other languages.')), 'writing')
  assert.equal(inferPluginCategory(plugin('squid', 'A toy for children.')), 'other')
})

test('both catalog snapshots have a complete, nonempty Chinese description for every entry', () => {
  const categories = new Set(PLUGIN_CATEGORIES.map(category => category.id))
  for (const source of ['public', 'full']) {
    const entries = Object.entries(catalog.entries).filter(([key]) => key.startsWith(`${source}:`))
    assert.equal(entries.length, catalog.sources[source].count, `${source}: translation coverage`)
    assert.ok(catalog.sources[source].revision)
    for (const [key, entry] of entries) {
      assert.match(entry.title, /[\u3400-\u9fff]/, `${key}: Chinese title`)
      assert.match(entry.description, /[\u3400-\u9fff]/, `${key}: Chinese description`)
      assert.ok(categories.has(entry.category), `${key}: known category`)
      assert.ok(entry.tags.length > 0)
      assert.ok(entry.tags.every(tag => /[\u3400-\u9fff]/.test(tag)), `${key}: Chinese tags`)
      assert.ok(entry.fingerprint)
    }
  }
})
