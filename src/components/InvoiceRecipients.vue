<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { Mail, Plus, X } from 'lucide-vue-next'
import { requestInvoiceRecipients, type ApiError, type InvoiceRecipient, type InvoiceRecipientAction, type InvoiceRecipientSelection } from '../api'

const emit = defineEmits<{ select: [id: string]; saved: [message: string] }>()
const limit = 4
const codeLifetime = 5 * 60_000
const sessionLifetime = 30 * 60_000
const items = ref<InvoiceRecipient[]>([])
const verifiedItems = computed(() => items.value.filter(item => item.verified === true))
const defaultId = computed(() => verifiedItems.value.find(item => item.isDefault)?.id || '')
const atLimit = computed(() => items.value.length >= limit)
const ready = ref(false)
const lookupPending = ref(false)
const lookupError = ref('')
const dialog = ref<HTMLDialogElement>()
const mode = ref<'add' | 'edit' | 'delete'>('add')
const title = computed(() => ({ add: '添加接收邮箱', edit: '编辑接收邮箱', delete: '删除接收邮箱' })[mode.value])
const busy = ref(false)
const error = ref('')
const draft = ref<Omit<InvoiceRecipient, 'verified'>>({ id: '', recipientEmail: '', remark: '', isDefault: false })
const address = computed(() => draft.value.recipientEmail.trim().toLowerCase())
const code = ref('')
const challenge = ref<{ address: string; id: string; expires: number }>()
const now = ref(Date.now())
const cooldowns = reactive(new Map<string, number>())
const cooldown = computed(() => Math.max(0, Math.ceil(((cooldowns.get(address.value) || 0) - now.value) / 1000)))
const codeSent = computed(() => challenge.value?.address === address.value
  && challenge.value.id === draft.value.id && challenge.value.expires > now.value)
const canSave = computed(() => codeSent.value && /^\d{6}$/.test(code.value))
let token = ''
let expiresAt = 0
let expiryTimer: number | undefined
let cooldownTimer: number | undefined
let disposed = false

function clearCode() {
  code.value = ''
  challenge.value = undefined
}

watch(address, () => {
  clearCode()
  error.value = ''
})

function refreshClock() {
  now.value = Date.now()
  for (const [email, until] of cooldowns) {
    if (now.value >= until) cooldowns.delete(email)
  }
  if (challenge.value && now.value >= challenge.value.expires) {
    clearCode()
    error.value = '验证码已过期，请重新获取。'
  }
  if (!challenge.value && !cooldowns.size) window.clearInterval(cooldownTimer)
}

function markSent(recipientEmail: string, id: string) {
  const sentAt = Date.now()
  code.value = ''
  challenge.value = { address: recipientEmail, id, expires: sentAt + codeLifetime }
  cooldowns.set(recipientEmail, sentAt + 60_000)
  window.clearInterval(cooldownTimer)
  refreshClock()
  cooldownTimer = window.setInterval(refreshClock, 1000)
}

function validAddress(value: string) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value)
}

function savedAddresses(list: InvoiceRecipient[]) {
  return list.filter(item => item.id && validAddress(item.recipientEmail)).slice(0, limit)
}

async function lookup() {
  if (lookupPending.value || disposed) return
  window.clearTimeout(expiryTimer)
  token = ''
  ready.value = false
  clearCode()
  lookupPending.value = true
  const started = Date.now()
  try {
    const result = await requestInvoiceRecipients({ action: 'list' })
    if (disposed) return
    if (result?.verified !== true || !result.token || !Array.isArray(result.items)) {
      items.value = []
      lookupError.value = '当前服务器尚未支持接收邮箱验证，请更新服务后重试。'
      return
    }
    token = result.token
    expiresAt = started + sessionLifetime
    items.value = savedAddresses(result.items)
    ready.value = true
    lookupError.value = ''
    expiryTimer = window.setTimeout(expire, expiresAt - Date.now())
  } catch (cause) {
    if (disposed) return
    items.value = []
    const failure = cause as ApiError
    lookupError.value = failure?.status === 404 && !failure.reason
      ? '常用邮箱服务暂不可用，当前服务器尚未提供新版接口。'
      : '常用邮箱服务暂不可用，请稍后重试。'
  } finally {
    lookupPending.value = false
  }
}

function expire() {
  if (challenge.value) error.value = '邮箱列表已刷新，请重新获取验证码。'
  void lookup()
}

function selection(id: string): InvoiceRecipientSelection | null {
  if (!id || busy.value || !ready.value) return null
  if (!token || Date.now() >= expiresAt) {
    expire()
    return null
  }
  const item = verifiedItems.value.find(item => item.id === id)
  return item ? { recipientEmail: item.recipientEmail, recipientId: item.id, recipientToken: token } : null
}

onMounted(lookup)

onUnmounted(() => {
  disposed = true
  window.clearTimeout(expiryTimer)
  window.clearInterval(cooldownTimer)
  token = ''
})

async function open(next: typeof mode.value, item?: InvoiceRecipient) {
  if (busy.value || !ready.value) return
  mode.value = next
  draft.value = item ? { ...item } : { id: '', recipientEmail: '', remark: '', isDefault: !items.value.length }
  error.value = ''
  clearCode()
  refreshClock()
  await nextTick()
  dialog.value?.showModal()
}

function close() {
  dialog.value?.close()
  clearCode()
  draft.value = { id: '', recipientEmail: '', remark: '', isDefault: false }
  error.value = ''
}

type BookAction = Exclude<InvoiceRecipientAction, { action: 'list' }>
async function run(action: BookAction) {
  if (busy.value || !ready.value) return
  error.value = ''
  if (!token || Date.now() >= expiresAt) {
    expire()
    return
  }
  busy.value = true
  try {
    const data = await requestInvoiceRecipients(action)
    if (disposed || action.token !== token) return
    if (action.action === 'send_recipient_code') {
      if (!data.sent) throw new Error('验证码发送失败，请稍后重试。')
      markSent(action.recipientEmail, action.id)
      return
    }
    if (!data.verified || !Array.isArray(data.items) || data.token !== token) {
      throw new Error('未能读取收票邮箱，请刷新后重试。')
    }
    const savedItems = savedAddresses(data.items)
    if (action.action === 'verify_save') {
      clearCode()
      const saved = savedItems.find(item => item.verified === true && (!action.id || item.id === action.id)
        && item.recipientEmail.toLowerCase() === action.recipientEmail)
      if (!saved) throw new Error('后台未确认保存接收邮箱，请重新查看常用邮箱。')
      emit('select', saved.id)
      emit('saved', action.id ? '接收邮箱已更新。' : '接收邮箱已添加。')
    }
    items.value = savedItems
    close()
  } catch (cause) {
    if (disposed) return
    const { status, reason } = cause as ApiError
    if (action.action === 'verify_save') code.value = ''
    if (reason === 'INVOICE_ACCOUNT_RECIPIENT_SESSION' || reason === 'INVOICE_RECIPIENT_MISSING') {
      expire()
      error.value = '邮箱列表已变更，请重新确认后再操作。'
    } else if (reason === 'INVOICE_RECIPIENT_LIMIT' || reason === 'INVOICE_RECIPIENT_DUPLICATE') {
      clearCode()
      error.value = reason === 'INVOICE_RECIPIENT_LIMIT'
        ? '最多保存 4 个接收邮箱，请先管理已保存的邮箱。'
        : '此邮箱已保存，请在常用邮箱中选择。'
    } else if (status === 404 && !reason) {
      error.value = '当前服务器尚未提供常用邮箱服务，请稍后重试。'
    } else {
      error.value = cause instanceof Error ? cause.message : '邮箱操作失败，请稍后重试。'
    }
  } finally {
    busy.value = false
  }
}

function validateDraft() {
  const duplicate = items.value.find(item => item.id !== draft.value.id && item.recipientEmail.toLowerCase() === address.value)
  if (!validAddress(address.value)) error.value = '请输入一个有效的接收邮箱。'
  else if (!draft.value.id && atLimit.value) error.value = '最多保存 4 个常用邮箱。'
  else if (duplicate) error.value = duplicate.verified ? '此邮箱已保存，请直接选择。' : '此邮箱已保存，请先在常用邮箱中验证。'
  else return true
  return false
}

async function sendCode() {
  if (busy.value || cooldown.value || !validateDraft()) return
  // Leave enough session lifetime for the entire code entry window.
  if (expiresAt - Date.now() < codeLifetime + 30_000) {
    await lookup()
    if (!ready.value || !dialog.value?.open || !validateDraft()) return
  }
  await run({ action: 'send_recipient_code', token, id: draft.value.id, recipientEmail: address.value })
}

function submit() {
  if (mode.value === 'delete') {
    void run({ action: 'delete', token, id: draft.value.id })
    return
  }
  refreshClock()
  if (!validateDraft() || !canSave.value) return
  void run({
    action: 'verify_save', token, code: code.value, id: draft.value.id, recipientEmail: address.value,
    remark: draft.value.remark.trim(), isDefault: draft.value.isDefault,
  })
}

defineExpose({ verifiedItems, hasRecipients: computed(() => items.value.length > 0), ready, defaultId, atLimit, busy, lookupError, lookupPending, lookup, open, selection, expire })
</script>

<template>
  <article class="new-theme-invoice-card invoice-recipients">
    <header>
      <div class="heading"><Mail :size="17" /><strong>接收发票邮箱</strong><small v-if="ready">{{ items.length }} / 4</small></div>
      <button type="button" class="primary" :disabled="!ready || busy || atLimit" @click="open('add')">
        <Plus :size="15" />添加接收邮箱
      </button>
    </header>
    <div v-if="lookupError" class="actions" role="status">
      <p>{{ lookupError }}</p>
      <button type="button" :disabled="lookupPending" @click="lookup">{{ lookupPending ? '检查中…' : '重试' }}</button>
    </div>
    <div v-if="items.length" class="addresses">
      <div v-for="item in items" :key="item.id" class="address">
        <div class="caption">
          <div class="heading">
            <strong :title="item.remark">{{ item.remark || '收票邮箱' }}</strong>
            <em v-if="!item.verified">待验证</em>
            <em v-else-if="item.isDefault">默认</em>
          </div>
          <span :title="item.recipientEmail">{{ item.recipientEmail }}</span>
        </div>
        <div class="actions">
          <button v-if="item.verified && !item.isDefault" type="button" :disabled="!ready || busy" @click="run({ action: 'default', token, id: item.id })">设为默认</button>
          <button type="button" :disabled="!ready || busy" @click="open('edit', item)">{{ item.verified ? '编辑' : '去验证' }}</button>
          <button type="button" class="remove" :disabled="!ready || busy" @click="open('delete', item)">删除</button>
        </div>
      </div>
    </div>
    <p v-if="error && !dialog?.open" class="error" role="alert">{{ error }}</p>
    <dialog ref="dialog" class="invoice-recipient-dialog" aria-labelledby="recipient-dialog-title"
      @keydown.esc.stop @cancel.prevent="!busy && close()">
      <form novalidate @submit.prevent="submit">
        <header>
          <strong id="recipient-dialog-title">{{ title }}</strong>
          <button type="button" :disabled="busy" aria-label="关闭邮箱窗口" @click="close"><X :size="16" /></button>
        </header>
        <fieldset :disabled="busy || !ready">
          <p v-if="mode === 'delete'">确认删除 {{ draft.recipientEmail }}？已提交的开票申请不受影响。</p>
          <template v-else>
            <label>邮箱地址<input v-model="draft.recipientEmail" autofocus type="email" autocomplete="off" maxlength="254" placeholder="请输入接收邮箱" /></label>
            <label>备注<input v-model="draft.remark" maxlength="40" placeholder="备注（选填）" /></label>
            <label class="checkbox"><input v-model="draft.isDefault" type="checkbox" />开票时默认选中此邮箱</label>
            <div class="verification">
              <p role="status">
                <template v-if="codeSent">验证码已发送至 <b>{{ challenge?.address }}</b>，<span>5 分钟内有效。</span></template>
                <template v-else>验证码将发送到上方填写的接收邮箱，<span>5 分钟内有效。</span></template>
              </p>
              <div class="code">
                <input v-model.trim="code" :disabled="!codeSent" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="邮箱验证码" placeholder="6 位验证码" />
                <button type="button" :disabled="!!cooldown" @click="sendCode">{{ cooldown ? cooldown + ' 秒后重发' : '获取验证码' }}</button>
              </div>
            </div>
          </template>
        </fieldset>
        <p v-if="error || lookupError" class="error" role="alert">{{ lookupError || error }}</p>
        <footer>
          <button type="button" :disabled="busy" @click="close">取消</button>
          <button class="primary" type="submit" :disabled="busy || !ready || (mode !== 'delete' && !canSave)">
            {{ busy ? '处理中…' : mode === 'delete' ? '确认删除' : mode === 'add' ? '验证并添加' : '验证并保存' }}
          </button>
        </footer>
      </form>
    </dialog>
  </article>
</template>

<style scoped>
.invoice-recipients {
  --mail-accent: #0e7490;
  --mail-danger: #be123c;
  --mail-soft: color-mix(in srgb, var(--mail-accent) 7%, var(--background));
  color: var(--foreground);
  font-size: 0.82rem;
  line-height: 1.5;
}

.mode-dark .invoice-recipients {
  --mail-accent: #67e8f9;
  --mail-danger: #fda4af;
}

header, footer, .heading, .actions, .address, .code, button, .checkbox {
  display: flex;
  align-items: center;
  gap: 0.46rem;
}

header, .address { justify-content: space-between; }
header, .actions { flex-wrap: wrap; }
header strong { font-size: 1rem; font-weight: 850; }
.heading svg, em { color: var(--mail-accent); }
small, .caption span { color: var(--muted-foreground); font-size: 0.76rem; }
p { overflow-wrap: anywhere; }

.addresses {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(26rem, 100%), 1fr));
  gap: 0.5rem;
}

.address, .verification {
  padding: 0.6rem 0.72rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--mail-soft);
}

.caption { display: grid; min-width: 0; }
.caption strong, .caption span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
em {
  flex-shrink: 0;
  padding: 0.06rem 0.38rem;
  border-radius: 0.35rem;
  background: color-mix(in srgb, var(--mail-accent) 12%, transparent);
  font-size: 0.68rem;
  font-style: normal;
}

button {
  justify-content: center;
  min-height: 2rem;
  padding: 0 0.68rem;
  border: 1px solid var(--border);
  border-radius: 0.62rem;
  background: var(--background);
  color: inherit;
  font-size: 0.78rem;
  font-weight: 750;
  white-space: nowrap;
}

.address .actions { flex-shrink: 0; gap: 0.25rem; }
.address button { padding: 0 0.42rem; min-height: 1.75rem; font-size: 0.73rem; }
.remove, .error { color: var(--mail-danger); }
button:hover:enabled { border-color: currentColor; }
button:disabled { opacity: 0.55; }
.primary { background: #0e7490; border-color: #0e7490; color: #fff; }
.primary:hover:enabled { background: #155e75; border-color: #155e75; }

.invoice-recipient-dialog {
  width: min(27rem, calc(100vw - 2rem));
  max-height: calc(100vh - 2rem);
  margin: auto;
  overflow-y: auto;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 1rem;
  color: var(--foreground);
  background: var(--background);
  box-shadow: 0 24px 64px rgb(0 0 0 / 24%);
}

.invoice-recipient-dialog::backdrop { background: rgb(6 13 25 / 58%); }
form, fieldset, .verification, label { display: grid; min-width: 0; gap: 0.75rem; }
form { padding: 1rem 1.1rem; }
form header button { width: 2rem; padding: 0; background: var(--muted); }
fieldset { margin: 0; padding: 0; border: 0; }
label { gap: 0.3rem; font-weight: 700; }
.checkbox { cursor: pointer; font-size: 0.78rem; }
input[type="checkbox"] { margin: 0; accent-color: #0891b2; }
input:not([type="checkbox"]) {
  width: 100%;
  min-width: 0;
  min-height: 2.3rem;
  padding: 0 0.68rem;
  border: 1px solid var(--border);
  border-radius: 0.62rem;
  background: var(--background);
  color: var(--foreground);
  font-size: 0.82rem;
  font-weight: 550;
}

input:focus { border-color: #0891b2; }
.verification { gap: 0.58rem; padding: 0.8rem; }
.verification span { white-space: nowrap; }
.verification b, .code button { color: var(--mail-accent); }
.code button { min-height: 2.3rem; flex-shrink: 0; }
p { margin: 0; font-size: 0.79rem; line-height: 1.65; }
footer { justify-content: flex-end; padding-top: 0.75rem; border-top: 1px solid var(--border); }
footer button { min-height: 2.16rem; min-width: 4.75rem; }

@media (max-width: 620px) {
  .address { flex-direction: column; align-items: stretch; }
  .address .actions { justify-content: flex-end; }
}
</style>
