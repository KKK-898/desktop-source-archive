<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { UsageDistributionStat } from '../api'
import { formatDeduction, formatUsageCount } from '../usage-format'

const props = defineProps<{
  title: string
  dimension: string
  rows: (UsageDistributionStat & { label: string })[]
  loading: boolean
  failed: boolean
}>()

const palette = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16']
const metric = ref<'total_tokens' | 'actual_cost'>('total_tokens')
const hovered = ref<number | null>(null)
const table = ref<HTMLDivElement | null>(null)
const segments = computed(() => {
  const field = metric.value
  const sorted = [...props.rows].sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1))
  const total = sorted.reduce((sum, row) => sum + (row[field] ?? 0), 0)
  let offset = 0
  return sorted.map((row, index) => {
    const value = row[field]
    const share = total > 0 && value != null ? value * 100 / total : 0
    const color = palette[index] ?? `hsl(${index * 137.5 % 360} 74% 56%)`
    const percentage = value == null || !total ? '—' : `${share.toFixed(1)}%`
    const segment = { row, share, color, percentage, offset }
    offset += share
    return segment
  })
})

watch(segments, () => {
  hovered.value = null
  table.value?.scrollTo(0, 0)
})
</script>

<template>
  <section class="usage-chart-card">
    <header>
      <h3>{{ title }}</h3>
      <div class="metric" role="group" :aria-label="title">
        <button type="button" :aria-pressed="metric === 'total_tokens'" @click="metric = 'total_tokens'">按 Token</button>
        <button type="button" :aria-pressed="metric === 'actual_cost'" @click="metric = 'actual_cost'">按扣费</button>
      </div>
    </header>
    <div v-if="loading" class="usage-chart-empty">加载中…</div>
    <div v-else-if="failed" class="usage-chart-empty">加载失败，请刷新重试</div>
    <div v-else-if="!segments.length" class="usage-chart-empty">暂无记录</div>
    <div v-else class="distribution">
      <svg viewBox="0 0 100 100" aria-hidden="true" @mouseleave="hovered = null">
        <g fill="none" stroke-width="23" transform="rotate(-90 50 50)">
          <circle cx="50" cy="50" r="38" stroke="var(--chart-line)" />
          <circle
            v-for="(segment, index) in segments" :key="index"
            cx="50" cy="50" r="38" pathLength="100"
            :stroke="segment.color" :stroke-dasharray="`${segment.share} 100`" :stroke-dashoffset="-segment.offset"
            :opacity="hovered === null || hovered === index ? 1 : 0.45"
            @mouseenter="hovered = index"
          >
            <title>{{ segment.row.label }} · {{ segment.percentage }}</title>
          </circle>
        </g>
        <text v-if="hovered !== null" x="50" y="54" text-anchor="middle">{{ segments[hovered]?.percentage }}</text>
      </svg>
      <div ref="table" class="table-scroll" @mouseleave="hovered = null">
        <table :aria-label="title">
          <thead>
            <tr><th>{{ dimension }}</th><th>请求</th><th>Token</th><th>扣费</th></tr>
          </thead>
          <tbody>
            <tr
              v-for="({ row, color }, index) in segments" :key="index"
              :class="{ highlighted: hovered === index }" @mouseenter="hovered = index"
            >
              <td :title="row.label"><i :style="{ background: color }" />{{ row.label }}</td>
              <td :title="row.requests.toLocaleString('en-US')">{{ row.requests.toLocaleString('en-US') }}</td>
              <td :title="row.total_tokens.toLocaleString('en-US')">{{ formatUsageCount(row.total_tokens) }}</td>
              <td :title="formatDeduction(row.actual_cost)">{{ formatDeduction(row.actual_cost, true) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>

<style scoped>
.metric {
  display: flex;
  padding: 2px;
  background: var(--chart-switch);
  border: 1px solid var(--chart-line);
  border-radius: 0.45rem;
}

.metric button {
  padding: 0.2rem 0.55rem;
  border: none;
  border-radius: 0.3rem;
  background: transparent;
  color: var(--chart-muted);
  font-size: 0.68rem;
  font-weight: 650;
  line-height: 1.25;
}

.metric button:hover {
  color: var(--chart-text);
}

.metric button[aria-pressed="true"] {
  background: var(--chart-active);
  color: var(--chart-text);
  box-shadow: 0 1px 3px rgb(15 23 42 / 10%);
}

.distribution {
  display: grid;
  grid-template-columns: clamp(5.5rem, 24%, 9rem) minmax(0, 1fr);
  gap: 0.75rem;
  min-height: 0;
}

svg {
  align-self: center;
  width: 100%;
}

text {
  font-size: 11px;
  font-weight: 750;
  fill: var(--chart-text);
}

.table-scroll {
  overflow: auto;
  scrollbar-width: thin;
}

table {
  width: 100%;
  min-width: 17.5rem;
  table-layout: fixed;
  border-spacing: 0;
  font-size: 0.7rem;
  color: var(--chart-muted);
  text-align: right;
  white-space: nowrap;
}

th, td {
  height: 1.51rem;
  padding: 0 0.18rem;
  overflow: hidden;
  text-overflow: ellipsis;
}

th {
  position: sticky;
  top: 0;
  background: var(--chart-bg);
  font-weight: 700;
}

th:first-child, td:first-child {
  text-align: left;
}

th:nth-child(2) { width: 3.6rem; }
th:nth-child(3) { width: 4.3rem; }
th:nth-child(4) { width: 4.7rem; }

td {
  border-top: 1px solid var(--chart-line);
  font-weight: 550;
}

td:first-child {
  color: var(--chart-text);
  font-weight: 650;
}

td:last-child {
  color: var(--chart-cost);
  font-weight: 700;
}

td i {
  display: inline-block;
  width: 0.45rem;
  height: 0.45rem;
  margin-right: 0.35rem;
  border-radius: 50%;
  vertical-align: 0.04rem;
}

tr.highlighted {
  background: var(--chart-hover);
}
</style>
