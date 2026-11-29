import { extractProviderReasoningLevels } from './provider-reasoning-levels.ts'

interface GeminiCatalogResponse {
  ok: boolean
  status: number
  payload: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readGeminiConversationModels({ ok, status, payload }: GeminiCatalogResponse): string[] {
  if (!ok) {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error.message : undefined
    if (status === 503 && typeof error === 'string' && /^No available Gemini accounts\b/i.test(error)) return []
    throw new Error(typeof error === 'string' ? error : `Gemini 模型目录读取失败（HTTP ${status}）`)
  }
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    throw new Error('Gemini 模型目录格式异常。')
  }
  const models = new Set<string>()
  for (const entry of payload.models) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new Error('Gemini 模型目录缺少模型名称。')
    }
    const methods = entry.supportedGenerationMethods
    if (Array.isArray(methods) && !methods.includes('generateContent') && !methods.includes('streamGenerateContent')) continue
    const name = entry.name.trim().replace(/^models\//, '')
    if (name && !/(?:^|[-_/])(?:image|embedding|imagen|veo|tts|live|native-audio)(?:[-_/]|$)/i.test(name)) models.add(name)
  }
  return [...models]
}

export async function fetchAggregateGeminiModels(apiKey: string, relayOrigin: string, platform?: string) {
  const baseUrl = relayOrigin.replace(/\/+$/, '') + (platform === 'antigravity' ? '/antigravity' : '')
  const path = '/v1beta/models'
  let response: GeminiCatalogResponse
  if (window.gaogeDesktop?.apiRequest) {
    response = await window.gaogeDesktop.apiRequest({ baseUrl, path, method: 'GET', token: apiKey })
  } else {
    const result = await fetch(`${baseUrl}${path}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    })
    response = { ok: result.ok, status: result.status, payload: await result.json().catch(() => null) }
  }
  const models = readGeminiConversationModels(response)
  const allowed = new Set(models)
  const entries = isRecord(response.payload) && Array.isArray(response.payload.models) ? response.payload.models : []
  const modelReasoningLevels = extractProviderReasoningLevels(entries, item => {
    const name = isRecord(item) && typeof item.name === 'string' ? item.name.trim().replace(/^models\//, '') : ''
    return allowed.has(name) ? name : ''
  })
  return { models, baseUrl, catalogEmpty: models.length === 0, modelReasoningLevels }
}

