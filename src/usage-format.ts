const compactCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 })

export function formatUsageCount(value: number) {
  return compactCount.format(value)
}

// A missing deduction must stay distinct from a free request.
export function formatDeduction(value: number | null | undefined, compact = false) {
  if (value == null || !Number.isFinite(value)) return '—'
  if (compact && value >= 1_000) return `$${formatUsageCount(value)}`
  return `$${value.toFixed(compact && value >= 1 ? 2 : 6)}`
}
