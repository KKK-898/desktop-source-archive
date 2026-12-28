<script setup lang="ts">
import { computed } from 'vue'
import type { UsageSnapshot, UsageStats } from '../api'
import UsageDistribution from './UsageDistribution.vue'
import UsageTokenTrend from './UsageTokenTrend.vue'

const props = defineProps<{
  dark: boolean
  snapshot: UsageSnapshot | null
  loading: boolean
  summary: UsageStats | null
  summaryLoading: boolean
}>()

const models = computed(() => (props.snapshot?.models ?? []).map(row => ({
  ...row, label: row.model || '未知模型',
})))
const groups = computed(() => (props.snapshot?.groups ?? []).map(row => ({
  ...row, label: row.group_name || (row.group_id ? `分组 #${row.group_id}` : '未分组'),
})))
const endpoints = computed(() => (props.summary?.endpoints ?? []).map(row => ({
  ...row, label: row.endpoint || '未知端点',
})))
</script>

<template>
  <div class="usage-charts" :class="{ dark }">
    <UsageDistribution title="模型分布" dimension="模型" :rows="models" :loading="loading" :failed="!snapshot" />
    <UsageDistribution title="分组使用分布" dimension="分组" :rows="groups" :loading="loading" :failed="!snapshot" />
    <UsageDistribution title="端点分布" dimension="端点" :rows="endpoints" :loading="summaryLoading" :failed="!summary" />
    <UsageTokenTrend :points="snapshot?.trend ?? []" :dark="dark" :loading="loading" :failed="!snapshot" />
  </div>
</template>

<style scoped>
.usage-charts {
  --chart-bg: #fff;
  --chart-line: #e3eaf3;
  --chart-text: #172033;
  --chart-muted: #52627a;
  --chart-hover: #eff5ff;
  --chart-switch: #f1f5f9;
  --chart-active: #fff;
  --chart-cost: #047857;
  position: sticky;
  left: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 27rem), 1fr));
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--chart-line);
  background: #f8fafc;
  color: var(--chart-text);
  font-variant-numeric: tabular-nums;
}

.usage-charts.dark {
  --chart-bg: #151f2e;
  --chart-line: #283649;
  --chart-text: #f1f5f9;
  --chart-muted: #a6b6cd;
  --chart-hover: #1f3048;
  --chart-switch: #1b283b;
  --chart-active: #33455f;
  --chart-cost: #34d399;
  background: #101722;
}

.usage-chart-card {
  display: grid;
  grid-template-rows: 1.625rem minmax(0, 1fr);
  gap: 0.25rem;
  height: 12.25rem;
  min-width: 0;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--chart-line);
  border-radius: 0.8rem;
  background: var(--chart-bg);
}

.usage-chart-card :deep(header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.usage-chart-card :deep(h3) {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 800;
}

.usage-chart-card :deep(.usage-chart-empty) {
  display: grid;
  place-items: center;
  color: var(--chart-muted);
  font-size: 0.76rem;
}
</style>
