export type InvoiceServiceListMode = 'merged' | 'separate'

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024

export function invoiceDevFallbackUrl(apiBase: string, page: Pick<URL, 'protocol' | 'hostname' | 'origin'>, trustedOrigins: readonly string[]) {
  if (page.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(page.hostname)) return undefined
  const match = /^https:\/\/([a-z0-9.-]+)\/api\/v1\/?$/.exec(apiBase)
  if (!match || !trustedOrigins.includes(`https://${match[1]}`)) return undefined
  return new URL(`/__gaoge-invoice-dev/${match[1]}/api/v1`, page.origin).href
}

async function readDocumentBody(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('服务清单响应超过大小限制。')
  }
  if (!response.body) throw new Error('服务器返回了空的服务清单。')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) {
        await reader.cancel()
        throw new Error('服务清单响应超过大小限制。')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

function serviceListFilename(disposition: string, extension: string) {
  const fallback = `AI模型服务清单.${extension}`
  const encoded = /(?:^|;)\s*filename\*=utf-8''([^;]+)/i.exec(disposition)?.[1]
  let filename = /(?:^|;)\s*filename="([^"]+)"/i.exec(disposition)?.[1] || ''
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded.trim())
    } catch {
      return fallback
    }
  }
  if (!filename.toLowerCase().endsWith(`.${extension}`) || filename.length > 180 ||
      /[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(filename) ||
      /^(?:\.|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(filename)) return fallback
  return filename
}

async function downloadError(response: Response) {
  let message = ''
  let reason = ''
  if (response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    try {
      const bytes = await readDocumentBody(response, 32 * 1024)
      const payload = JSON.parse(new TextDecoder().decode(bytes))
      const details = payload?.error ?? payload
      if (typeof details?.message === 'string') message = details.message.slice(0, 500)
      if (typeof details?.reason === 'string') reason = details.reason
    } catch {
      // Keep the HTTP status even if the upstream error body is malformed.
    }
  } else {
    await response.body?.cancel()
  }
  return Object.assign(new Error(message || `服务清单下载失败（HTTP ${response.status}）。`), {
    status: response.status,
    retryable: !reason && [502, 503, 504].includes(response.status),
    missingRoute: !reason && [404, 405].includes(response.status),
  })
}

export async function fetchInvoiceServiceList(
  baseUrls: string[], invoiceId: string, mode: InvoiceServiceListMode, accessToken: string, devFallback?: string,
) {
  const id = invoiceId.trim()
  if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) throw new Error('发票编号无效。')
  if (!accessToken.trim()) throw new Error('请先登录后再下载服务清单。')
  if (mode !== 'merged' && mode !== 'separate') throw new Error('服务清单生成方式无效。')
  const candidates = devFallback ? [...baseUrls, devFallback] : baseUrls
  for (const [index, baseUrl] of candidates.entries()) {
    const base = new URL(baseUrl)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) ||
        base.username || base.password || base.search || base.hash) throw new Error('服务清单 API 地址无效。')
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/desktop/invoices/${encodeURIComponent(id)}/service-list`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)
    try {
      const response = await fetch(base, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/pdf,application/zip',
        },
        body: JSON.stringify({ mode }),
      })
      if (!response.ok) {
        const error = await downloadError(response)
        if ((error.retryable || (devFallback && error.missingRoute)) && index + 1 < candidates.length) continue
        throw error
      }
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (mime !== 'application/pdf' && !(mode === 'separate' && mime === 'application/zip')) {
        await response.body?.cancel()
        throw new Error('服务器返回的服务清单格式不正确。')
      }
      const bytes = await readDocumentBody(response, MAX_DOCUMENT_BYTES)
      const pdf = mime === 'application/pdf'
      const signature = pdf ? [0x25, 0x50, 0x44, 0x46, 0x2d] : [0x50, 0x4b, 0x03, 0x04]
      if (!signature.every((byte, pos) => bytes[pos] === byte)) throw new Error('服务清单文件内容无效。')
      return {
        bytes,
        mime,
        fileName: serviceListFilename(response.headers.get('content-disposition') || '', pdf ? 'pdf' : 'zip'),
      }
    } catch (error) {
      if (!(error instanceof TypeError) && !controller.signal.aborted) throw error
      if (index + 1 === candidates.length) throw new Error('连接服务清单接口失败，请稍后重试。')
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('缺少服务清单 API 地址。')
}
