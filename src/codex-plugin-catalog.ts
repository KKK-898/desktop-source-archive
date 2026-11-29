import chineseCatalog from './data/plugin-catalog.zh-CN.json' with { type: 'json' }

export const PLUGIN_CATEGORIES = [
  { id: 'design', label: '设计创作' },
  { id: 'media', label: '图片音视频' },
  { id: 'development', label: '编程开发' },
  { id: 'office', label: '办公文档' },
  { id: 'data', label: '数据分析' },
  { id: 'research', label: '搜索研究' },
  { id: 'writing', label: '翻译写作' },
  { id: 'automation', label: '自动化工具' },
  { id: 'business', label: '营销商务' },
  { id: 'security', label: '安全管理' },
  { id: 'other', label: '其他工具' },
] as const

export type PluginCategoryId = typeof PLUGIN_CATEGORIES[number]['id']

export interface PluginCatalogText {
  id: string
  name: string
  displayName: string
  description: string
  tags: string[]
}

export interface LocalizedPluginText {
  title: string
  description: string
  tags: string[]
  category: PluginCategoryId
  originalName: string
  translated: boolean
}

interface CatalogTranslation {
  fingerprint: string
  title: string
  description: string
  tags: string[]
  category: PluginCategoryId
}

const entries = chineseCatalog.entries as unknown as Record<string, CatalogTranslation>

// This is a content-version check, not a package integrity or security hash.
// Bind translations to the actual source text so upstream edits do not inherit stale copy.
export function pluginTextFingerprint(plugin: PluginCatalogText): string {
  const text = JSON.stringify([plugin.name, plugin.displayName || '', plugin.description || '', plugin.tags || []])
  let first = 2166136261
  let second = 5381
  for (let index = 0; index < text.length; index++) {
    first = Math.imul(first ^ text.charCodeAt(index), 16777619)
    second = Math.imul(second, 33) ^ text.charCodeAt(index)
  }
  return `${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}`
}

const categoryKeywords: Record<Exclude<PluginCategoryId, 'other'>, string[]> = {
  design: ['design', 'ui', 'ux', 'figma', 'prototype', 'wireframe', 'branding', 'poster', 'slides', 'presentation', 'illustration', 'typography', '设计', '海报', '演示文稿'],
  media: ['image', 'photo', 'video', 'audio', 'music', 'voice', 'speech', 'subtitle', 'caption', 'transcription', 'podcast', 'animation', 'background removal', '图片', '视频', '音频', '语音', '字幕'],
  development: ['code', 'coding', 'developer', 'development', 'software', 'programming', 'debug', 'git', 'github', 'repository', 'sdk', 'typescript', 'python', 'react', 'deployment', 'unit test', '代码', '编程', '开发'],
  office: ['document', 'docs', 'pdf', 'spreadsheet', 'excel', 'word', 'calendar', 'meeting', 'email', 'gmail', 'outlook', 'notion', 'notes', 'task management', 'project management', '办公', '文档', '邮件', '日历', '会议'],
  data: ['database', 'sql', 'analytics', 'data analysis', 'statistics', 'dataset', 'chart', 'visualization', 'postgres', 'mysql', 'warehouse', 'dashboard', 'csv', '数据库', '统计', '数据分析', '可视化'],
  research: ['research', 'search', 'citation', 'bibliography', 'academic', 'paper', 'scholar', 'arxiv', 'literature', 'knowledge', 'web browsing', '检索', '研究', '论文', '搜索', '知识'],
  writing: ['writing', 'writer', 'copywriting', 'translation', 'translate', 'proofread', 'grammar', 'rewrite', 'storytelling', 'blog', 'language', '写作', '翻译', '校对', '文案'],
  automation: ['automation', 'automate', 'workflow', 'scheduling', 'reminder', 'integration', 'webhook', 'browser control', 'computer use', 'agent orchestration', '自动化', '工作流', '提醒'],
  business: ['crm', 'sales', 'marketing', 'seo', 'commerce', 'shopping', 'shopify', 'customer', 'invoice', 'finance', 'financial', 'stock', 'investment', 'payment', 'business', 'recruitment', '招聘', '营销', '商务', '客户', '金融'],
  security: ['security', 'password', 'credential', 'secret', 'vulnerability', 'encryption', 'privacy', 'authentication', 'permission', 'compliance', '安全', '密码', '凭据', '隐私', '合规'],
}

// Specific purposes beat incidental words such as "code" in a merchant category
// code or "design" in protein design.
const purposeRules: readonly [PluginCategoryId, RegExp][] = [
  ['security', /\b(password|credential|vulnerabilit\w*|identity (?:and access|management)|authentication|auth0|secret management|penetration test)\b|密码|凭据|身份认证|漏洞/i],
  ['research', /\b(protein|molecule|molecular|bioinformatics|genomic|scientific literature|academic research|clinical research)\b|蛋白质|生物信息|分子|学术研究/i],
  ['development', /\b(developer (?:kit|tools)|software development|coding agent|code review|debugg?\w*|build(?:ing)? (?:web |mobile )?apps?|typescript framework|api integration)\b|编程|软件开发|代码审查/i],
  ['media', /\b(image generation|background remov\w*|video edit\w*|text.to.speech|speech.to.text|audio transcrip\w*|subtitle generat\w*)\b|图像生成|视频编辑|语音合成/i],
  ['business', /\b(cashback|cash.back|checkout|invoic\w*|payment processing|recruit\w*|customer relationship|sales pipeline|e.commerce|credit card|stock market|investment|social listening)\b|返现|支付处理|招聘|客户关系|投资/i],
  ['writing', /\b(translat\w*|proofread\w*|copywriting|grammar check)\b|翻译|校对|写作/i],
]

function keywordMatch(text: string, keyword: string): boolean {
  if (/[^\x00-\x7f]/.test(keyword)) return text.includes(keyword)
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s_-]+')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:s|ing)?(?:$|[^a-z0-9])`, 'i').test(text)
}

/** A deterministic fallback for newly published entries; curated categories take priority. */
export function inferPluginCategory(plugin: PluginCatalogText): PluginCategoryId {
  const name = `${plugin.name} ${plugin.displayName}`.toLocaleLowerCase()
  const tags = (plugin.tags || []).join(' ').toLocaleLowerCase()
  const description = (plugin.description || '').toLocaleLowerCase()
  const namedPurpose = purposeRules.find(([, pattern]) => pattern.test(`${name} ${tags}`))
  if (namedPurpose) return namedPurpose[0]
  const describedPurpose = purposeRules.find(([, pattern]) => pattern.test(description.slice(0, 400)))
  if (describedPurpose) return describedPurpose[0]
  let selected: PluginCategoryId = 'other'
  let highest = 0
  for (const [category, keywords] of Object.entries(categoryKeywords)) {
    const score = keywords.reduce((sum, keyword) => sum
      + (keywordMatch(name, keyword) ? 6 : 0)
      + (keywordMatch(tags, keyword) ? 4 : 0)
      + (keywordMatch(description, keyword) ? 1 : 0), 0)
    if (score > highest) {
      selected = category as PluginCategoryId
      highest = score
    }
  }
  return selected
}

export function localizePlugin(plugin: PluginCatalogText, source: string): LocalizedPluginText {
  const originalName = plugin.displayName || plugin.name
  const candidate = entries[`${source}:${plugin.id}`]
  if (candidate && candidate.fingerprint === pluginTextFingerprint(plugin)) {
    return { ...candidate, originalName, translated: true }
  }
  const category = inferPluginCategory(plugin)
  return {
    title: originalName,
    description: '中文介绍待补充，可展开查看原文。',
    tags: [PLUGIN_CATEGORIES.find(item => item.id === category)!.label],
    category,
    originalName,
    translated: false,
  }
}
