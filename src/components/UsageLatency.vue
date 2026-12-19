<script setup lang="ts">
import { computed } from 'vue'
import type { UsageLog } from '../api'

const props = defineProps<{ log: UsageLog }>()

function formatTime(ms: number) {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`
  const seconds = Math.round(ms / 1_000)
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3_600)}h ${Math.floor(seconds % 3_600 / 60)}m`
}

function timing(ms: number | null | undefined, warn: number, slow: number, critical: number) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null
  const level = ms >= critical ? 'critical' : ms >= slow ? 'slow' : ms >= warn ? 'warn' : 'good'
  return { text: formatTime(ms), level, color: `var(--bar-${level})` }
}

const first = computed(() => timing(props.log.first_token_ms, 10_000, 30_000, 60_000))
const total = computed(() => timing(props.log.duration_ms, 60_000, 180_000, 300_000))
const outputRate = computed(() => {
  const { output_tokens: tokens, duration_ms: ms, image_count, image_output_tokens, billing_mode, request_type } = props.log
  if ((image_count ?? 0) > 0 || (image_output_tokens ?? 0) > 0 || billing_mode === 'image'
    || (request_type && !['sync', 'stream', 'ws_v2', 'cyber'].includes(request_type))
    || !Number.isFinite(tokens) || tokens <= 0 || ms == null || !Number.isFinite(ms) || ms <= 0) return '—'
  return `${(tokens * 1_000 / ms).toFixed(1)} tok/s`
})
</script>

<template>
  <span
    class="usage-latency"
    :style="{ '--start': first?.color ?? total?.color, '--end': total?.color ?? first?.color }"
  >
    <span>首字</span>
    <span :class="first?.level">{{ first?.text ?? '-' }}</span>
    <span>总耗时</span>
    <span :class="total?.level">{{ total?.text ?? '-' }}</span>
    <span title="输出 Token 数 ÷ 总耗时（包含首字等待时间）">输出 TPS</span>
    <span class="rate">{{ outputRate }}</span>
  </span>
</template>

<style scoped>
.usage-latency {
  --bar-good: #10b981;
  --bar-warn: #fbbf24;
  --bar-slow: #f97316;
  --bar-critical: #ef4444;
  display: grid;
  grid-template-columns: 0.22rem max-content max-content;
  align-items: baseline;
  gap: 0.12rem 0.45rem;
  color: #64748b;
  font-size: 0.69rem;
  font-variant-numeric: tabular-nums;
  line-height: 0.9rem;
  white-space: nowrap;
}

.usage-latency::before {
  content: '';
  grid-row: 1 / span 3;
  align-self: stretch;
  border-radius: 999px;
  background: linear-gradient(var(--start, #94a3b8) 40%, var(--end, #94a3b8) 60%);
}

.usage-latency span:nth-child(even) { font-weight: 500; }
.good { color: #047857; }
.warn { color: #b45309; }
.slow { color: #c2410c; }
.critical { color: #dc2626; }
.rate { color: #374151; }

.mode-dark .usage-latency { color: #8591a4; }
.mode-dark .good { color: #34d399; }
.mode-dark .warn { color: #fbbf24; }
.mode-dark .slow { color: #fb923c; }
.mode-dark .critical { color: #f87171; }
.mode-dark .rate { color: #d1d5db; }
</style>
