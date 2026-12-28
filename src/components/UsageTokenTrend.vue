<script setup lang="ts">
import { computed } from 'vue'
import {
  CategoryScale, Chart, Filler, Legend, LinearScale, LineElement, PointElement, Tooltip,
  type ChartOptions,
} from 'chart.js'
import { Line } from 'vue-chartjs'
import type { UsageTrendPoint } from '../api'
import { formatDeduction, formatUsageCount } from '../usage-format'

Chart.register(CategoryScale, LinearScale, LineElement, PointElement, Filler, Legend, Tooltip)

const props = defineProps<{
  points: UsageTrendPoint[]
  dark: boolean
  loading: boolean
  failed: boolean
}>()

const series = [
  ['input_tokens', '输入', '#3b82f6'],
  ['output_tokens', '输出', '#10b981'],
  ['cache_creation_tokens', '缓存写入', '#f59e0b'],
  ['cache_read_tokens', '缓存读取', '#06b6d4'],
] as const

function cacheHitRate(point: UsageTrendPoint) {
  const promptTokens = point.input_tokens + point.cache_creation_tokens + point.cache_read_tokens
  return promptTokens > 0 ? 100 * point.cache_read_tokens / promptTokens : 0
}

const data = computed(() => ({
  labels: props.points.map(point => point.date),
  datasets: [
    ...series.map(([field, label, color]) => ({
      label,
      data: props.points.map(point => point[field]),
      borderColor: color,
      backgroundColor: color + '1c',
      fill: true,
    })),
    {
      label: '缓存命中率',
      data: props.points.map(cacheHitRate),
      borderColor: '#8b5cf6',
      backgroundColor: '#8b5cf620',
      borderDash: [4, 4],
      yAxisID: 'percent',
    },
  ],
}))

const options = computed<ChartOptions<'line'>>(() => {
  const color = props.dark ? '#bdc9db' : '#475569'
  const grid = { color: props.dark ? '#2e394a' : '#e5eaf2' }
  const ticks = { color, font: { size: 10 } }
  const firstDay = props.points[0]?.date.slice(0, 10)
  const singleDay = props.points.every(point => point.date.startsWith(firstDay ?? ''))
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { intersect: false, mode: 'index' },
    elements: {
      line: { borderWidth: 2, cubicInterpolationMode: 'monotone' },
      point: { radius: props.points.length > 32 ? 0 : 2, hoverRadius: 4 },
    },
    plugins: {
      legend: {
        labels: { color, font: { size: 11 }, usePointStyle: true, boxHeight: 6, boxWidth: 6, padding: 10 },
      },
      tooltip: {
        bodyFont: { size: 11 },
        callbacks: {
          label({ dataset, parsed }) {
            const value = parsed.y ?? 0
            const text = dataset.yAxisID === 'percent' ? value.toFixed(1) + '%' : value.toLocaleString()
            return ` ${dataset.label}  ${text}`
          },
          footer(items) {
            const item = items[0]
            if (item) return `扣费  ${formatDeduction(props.points[item.dataIndex]?.actual_cost)}`
          },
        },
      },
    },
    scales: {
      x: {
        grid,
        ticks: {
          ...ticks, maxRotation: 0, autoSkipPadding: 12,
          callback(value) {
            const date = this.getLabelForValue(Number(value))
            return singleDay && date.length > 10 ? date.slice(11, 16) : date.slice(5, 16)
          },
        },
      },
      y: {
        grid, beginAtZero: true,
        ticks: { ...ticks, precision: 0, maxTicksLimit: 5, callback: value => formatUsageCount(Number(value)) },
      },
      percent: {
        type: 'linear', position: 'right', min: 0, max: 100,
        grid: { drawOnChartArea: false },
        ticks: { ...ticks, color: props.dark ? '#b49bff' : '#7c3aed', stepSize: 25, callback: value => value + '%' },
      },
    },
  }
})
</script>

<template>
  <section class="usage-chart-card">
    <header><h3>Token 使用趋势</h3></header>
    <div v-if="loading" class="usage-chart-empty">加载中…</div>
    <div v-else-if="failed" class="usage-chart-empty">加载失败，请刷新重试</div>
    <div v-else-if="!points.length" class="usage-chart-empty">暂无记录</div>
    <div v-else class="usage-trend-plot">
      <Line :data="data" :options="options" aria-label="Token 输入、输出、缓存写入、缓存读取及缓存命中率趋势" />
    </div>
  </section>
</template>

<style scoped>
.usage-trend-plot {
  position: relative;
  min-width: 0;
  min-height: 0;
}
</style>
