const effortOrder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function normalizedEfforts(value: unknown): string[] | undefined {
  if (Array.isArray(value) && !value.length) return []
  const entries = typeof value === 'string' ? value.split(/[,|\t\n\v\f\r ]+/) : value
  if (!Array.isArray(entries)) return undefined
  const levels = new Set<string>()
  for (const item of entries) {
    const row = record(item)
    const raw = typeof item === 'string' ? item : [row.effort, row.reasoningEffort, row.level, row.name, row.value, row.id]
      .find(field => typeof field === 'string')
    if (typeof raw !== 'string') continue
    const label = raw.trim().toLowerCase()
    levels.add(/^(?:x[-_]high|extra[-_]?high)$/.test(label) ? 'xhigh' : label)
  }
  const result = effortOrder.filter(level => levels.has(level))
  return result.length ? result : undefined
}

export function extractProviderReasoningLevels(entries: unknown[], modelName: (item: unknown) => string): Record<string, string[]> | undefined {
  const declarations = new Map<string, string[]>()
  for (const item of entries) {
    const model = modelName(item)
    if (!model || declarations.has(model)) continue
    const row = record(item)
    const reasoning = record(row.reasoning)
    const capabilities = record(row.capabilities)
    const candidates = [row.supported_reasoning_levels, row.supportedReasoningEfforts, row.reasoning_efforts,
      row.supported_reasoning_efforts, row.reasoning_levels, reasoning.efforts, reasoning.supported_efforts,
      reasoning.levels, reasoning.supported_levels, capabilities.reasoning_efforts, record(capabilities.supports).reasoning_effort]
    for (const candidate of candidates) {
      const levels = normalizedEfforts(candidate)
      if (levels !== undefined) {
        declarations.set(model, levels)
        break
      }
    }
  }
  return declarations.size ? Object.fromEntries(declarations) : undefined
}

export function listedReasoningLevels(models: string[], levels?: Record<string, string[]>): Record<string, string[]> | undefined {
  if (!levels) return undefined
  const entries = models.filter(model => Object.hasOwn(levels, model)).map(model => [model, [...levels[model]]])
  return entries.length ? Object.fromEntries(entries) : undefined
}
