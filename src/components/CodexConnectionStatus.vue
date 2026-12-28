<script setup lang="ts">
import { ref, watch } from 'vue'

const props = defineProps<{ busy: boolean, canRestart?: boolean }>()
const emit = defineEmits<{
  restart: []
  locale: [NonNullable<GaogeDesktopCodexConnection['locale']>]
}>()
const status = ref('')
const warning = ref(false)
const restart = ref(false)

// Keep page connectivity separate from login results and model eligibility.
// Only the visible page polls. A restart invalidates any in-flight response.
watch(() => props.busy, (busy, _, cleanup) => {
  let timer: number | undefined
  let active = true
  let reading = false
  let waitingSince = 0
  const read = window.gaogeDesktop?.getCodexConnectionStatus
  status.value = ''
  warning.value = restart.value = false
  if (busy || !read) return
  const refresh = async () => {
    if (!active || reading || document.hidden) return
    window.clearTimeout(timer)
    reading = true
    let delay = 15000
    try {
      const result = await read()
      if (!active) return
      if (result.connected && result.reason === 'connected') {
        waitingSince = 0
        warning.value = result.locale === 'unsupported'
        restart.value = false
        status.value = warning.value ? '已连接主窗口，中文接口待适配'
          : result.locale === 'applied' ? '已连接主窗口，中文界面已生效'
            : result.locale === 'pending' ? '已连接主窗口，正在检查中文界面' : '已连接 ChatGPT 主窗口'
        if (result.locale) emit('locale', result.locale)
        if (result.locale === 'pending') delay = 4000
      } else if (result.reason === 'awaiting-bridge') {
        waitingSince ||= Date.now()
        warning.value = Date.now() - waitingSince >= 15000
        restart.value = warning.value
        status.value = warning.value
          ? '主窗口已打开，增强连接仍在恢复。若长时间未恢复，请保存工作后重启 ChatGPT。'
          : '主窗口已打开，正在恢复增强连接…'
        delay = warning.value ? 5000 : 1500
      } else if (result.reason === 'not-running') {
        status.value = 'ChatGPT 尚未启动'
        warning.value = restart.value = false
        waitingSince = 0
        delay = 5000
      } else {
        waitingSince ||= Date.now()
        warning.value = Date.now() - waitingSince >= 15000
        restart.value = warning.value
        if (warning.value) {
          status.value = result.reason === 'port-unavailable'
            ? 'ChatGPT 正在运行，但增强端口未连接。请保存工作后从高阁重启 ChatGPT。'
            : '未连接到 ChatGPT 主窗口。请打开主窗口，若仍未连接，请从高阁重启。'
        } else {
          status.value = '正在连接 ChatGPT 主窗口…'
          delay = 1500
        }
      }
    } catch {
      if (!active) return
      warning.value = true
      restart.value = false
      status.value = '暂时无法确认主窗口连接，稍后自动重试。'
    } finally {
      reading = false
      if (active && !document.hidden) timer = window.setTimeout(refresh, delay)
    }
  }
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('focus', refresh)
  cleanup(() => {
    active = false
    window.clearTimeout(timer)
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('focus', refresh)
  })
  void refresh()
}, { immediate: true })
</script>

<template>
  <div v-if="status" class="codex-connection" :class="{ warning }" role="status">
    <span>{{ status }}</span>
    <button v-if="canRestart && restart" type="button" @click="emit('restart')">重启 ChatGPT</button>
  </div>
</template>

<style scoped>
.codex-connection {
  display: flex;
  grid-column: 1 / -1;
  align-items: center;
  flex-wrap: wrap;
  gap: .4rem .8rem;
  font-size: .78rem;
  line-height: 1.5;
  color: #64748b;
}
.codex-connection.warning { color: #a4500b; }
.mode-dark .codex-connection { color: #afbed6; }
.mode-dark .codex-connection.warning { color: #ffc281; }
button {
  font: inherit;
  color: inherit;
  background: none;
  cursor: pointer;
  text-decoration: underline;
  border: 0;
  padding: 0;
}
</style>
