import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { PLUGIN_CATEGORIES, inferPluginCategory, pluginTextFingerprint } from '../src/codex-plugin-catalog.ts'

// Offline build step. Original indexes and translation inputs are supplied explicitly.
// No network translation, API key or extra dependency is needed by the application.
const { values } = parseArgs({ options: {
  public: { type: 'string' },
  full: { type: 'string' },
  translations: { type: 'string' },
  curated: { type: 'string', default: fileURLToPath(new URL('../src/data/plugin-catalog-curated.json', import.meta.url)) },
  'full-curated-directory': { type: 'string', default: fileURLToPath(new URL('../src/data/', import.meta.url)) },
  output: { type: 'string', default: fileURLToPath(new URL('../src/data/plugin-catalog.zh-CN.json', import.meta.url)) },
  'allow-incomplete': { type: 'boolean', default: false },
} })
if (!values.public || !values.full) throw new Error('Provide --public and --full catalog JSON paths.')
const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
const [publicIndex, fullIndex, curated, translations] = await Promise.all([
  readJson(values.public), readJson(values.full), readJson(values.curated),
  values.translations ? readJson(values.translations) : {},
])
const hasChinese = text => typeof text === 'string' && /[\u3400-\u9fff]/.test(text)
const cleanTranslation = text => text?.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim()
const categoryLabels = Object.fromEntries(PLUGIN_CATEGORIES.map(category => [category.id, category.label]))
const acceptsSource = (entry, plugin) => entry && (entry.fingerprint === pluginTextFingerprint(plugin)
  || (values['allow-incomplete'] && !entry.fingerprint))
const curatedByFingerprint = new Map(publicIndex.plugins
  .filter(plugin => acceptsSource(curated[plugin.name], plugin))
  .map(plugin => [pluginTextFingerprint(plugin), curated[plugin.name]]))
const fullCurated = {}
for (const filename of await readdir(values['full-curated-directory'])) {
  if (!/^plugin-catalog-full-\d+\.json$/.test(filename)) continue
  const shard = await readJson(path.join(values['full-curated-directory'], filename))
  for (const [id, entry] of Object.entries(shard)) {
    if (fullCurated[id]) throw new Error(`Duplicate full catalog curation: ${id}`)
    fullCurated[id] = entry
  }
}
const entries = {}
const missing = []
const stats = {}
const sources = {}
for (const [source, index] of Object.entries({ public: publicIndex, full: fullIndex })) {
  sources[source] = { repository: index.repository, revision: index.revision, updatedAt: index.updatedAt, count: index.plugins.length }
  stats[source] = { translated: 0, curated: 0, categories: {} }
  for (const plugin of index.plugins) {
    const fingerprint = pluginTextFingerprint(plugin)
    const manual = curatedByFingerprint.get(fingerprint)
      || (source === 'full' && acceptsSource(fullCurated[plugin.id], plugin) ? fullCurated[plugin.id] : undefined)
    const category = manual?.category || inferPluginCategory(plugin)
    if (!(category in categoryLabels)) throw new Error(`Invalid category for ${source}:${plugin.id}`)
    const translatedDescription = cleanTranslation(manual?.description || translations[plugin.description] || '')
    const originalName = plugin.displayName || plugin.name
    const translatedName = cleanTranslation(manual?.title || translations[originalName] || '')
    if (!hasChinese(translatedDescription) || !hasChinese(translatedName)) {
      missing.push({ source, id: plugin.id, name: plugin.name })
      continue
    }
    const title = translatedName
    const translatedTags = (plugin.tags || []).map(tag => cleanTranslation(translations[tag] || tag)).filter(hasChinese)
    const tags = [...new Set([categoryLabels[category], ...translatedTags])]
    entries[`${source}:${plugin.id}`] = { fingerprint, title, description: translatedDescription, tags, category }
    stats[source].translated++
    if (manual) stats[source].curated++
    stats[source].categories[category] = (stats[source].categories[category] || 0) + 1
  }
}
if (missing.length && !values['allow-incomplete']) {
  throw new Error(`${missing.length} entries have no verified Chinese title and description. First entries: ${JSON.stringify(missing.slice(0, 5))}`)
}
await writeFile(values.output, `${JSON.stringify({ schemaVersion: 1, sources, entries })}\n`, 'utf8')
console.log(JSON.stringify({ output: values.output, stats, missing: missing.length }, null, 2))
