/// <reference types="vite/client" />
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Connect, Plugin } from 'vite'
import { parseTrustedRelayOrigins } from '../src/frontend-deployment.ts'

const prefix = '/__gaoge-invoice-dev'
const route = /^\/__gaoge-invoice-dev\/([a-z0-9.-]+)\/api\/v1\/desktop\/invoices\/([^/?#]+)\/service-list$/
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/
const localPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function fail(response: ServerResponse, status: number, message: string, reason?: string) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify({ message, reason }))
}

async function readMode(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024) {
      request.resume()
      return null
    }
    chunks.push(chunk)
  }
  try {
    const mode = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.mode
    return mode === 'merged' || mode === 'separate' ? mode : null
  } catch {
    return null
  }
}

async function devKey() {
  if (process.env.INVOICE_DEV_KEY?.trim()) return process.env.INVOICE_DEV_KEY.trim()
  if (!process.env.LOCALAPPDATA) return ''
  const keyFile = path.join(process.env.LOCALAPPDATA, 'GaogeFree', 'invoice-dev', 'key')
  return (await readFile(keyFile, 'utf8').catch(() => '')).trim()
}

async function forward(request: IncomingMessage, response: ServerResponse, trustedOrigins: Set<string>) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  const host = request.headers.host || ''
  if (!localPeers.has(request.socket.remoteAddress || '') || !loopbackHost.test(host)
      || request.headers.origin !== `http://${host}`) {
    return fail(response, 403, '服务清单开发接口仅允许本机开发页面同源访问。')
  }
  if (request.method !== 'POST') return fail(response, 405, '请通过 POST 请求生成开发服务清单。')
  const match = route.exec(request.url || '')
  if (!match || !trustedOrigins.has(`https://${match[1]}`)) return fail(response, 404, '未找到该开发服务清单接口。')
  let invoiceId: string
  try {
    invoiceId = decodeURIComponent(match[2])
  } catch {
    return fail(response, 400, '发票编号无效。')
  }
  if (!invoiceId.trim() || invoiceId === '.' || invoiceId === '..' || /[/\\\u0000-\u001f\u007f]/.test(invoiceId)) {
    return fail(response, 400, '发票编号无效。')
  }
  const authorization = request.headers.authorization || ''
  if (!/^Bearer [^\s,]+$/i.test(authorization)) return fail(response, 401, '请先登录后再生成服务清单。')
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail(response, 415, '服务清单请求需要 JSON 格式。')
  }
  const mode = await readMode(request)
  if (!mode) return fail(response, 400, '请选择逐单生成或合并生成。')
  const key = await devKey()
  if (!key) return fail(response, 503, '本机服务清单开发助手尚未配置，请先启动开发助手。')

  const controller = new AbortController()
  const abort = () => controller.abort()
  response.once('close', abort)
  const timer = setTimeout(abort, 110_000)
  try {
    const upstream = await fetch(`http://127.0.0.1:4188/api/v1/desktop/invoices/${encodeURIComponent(invoiceId)}/service-list`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: authorization,
        'X-Invoice-Dev-Key': key,
        'X-Invoice-Api-Host': match[1],
        'Content-Type': 'application/json',
        Accept: 'application/pdf,application/zip,application/json',
      },
      body: JSON.stringify({ mode }),
    })
    const contentType = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (!upstream.ok) {
      if (contentType !== 'application/json') {
        await upstream.body?.cancel()
        return fail(response, upstream.status, `本机服务清单开发助手返回 HTTP ${upstream.status}。`)
      }
      type HelperError = { message?: unknown; reason?: unknown }
      const json = await upstream.json().catch(() => null) as (HelperError & { error?: HelperError }) | null
      const details = json?.error ?? json
      const message = typeof details?.message === 'string' ? details.message : ''
      const safeMessage = message.replaceAll(key, '[已隐藏]').replaceAll(authorization.slice(7), '[已隐藏]').slice(0, 500)
      const reason = details?.reason
      const safeReason = typeof reason === 'string' && /^[A-Z0-9_]{1,80}$/.test(reason)
        && !reason.includes(key) && !reason.includes(authorization.slice(7)) ? reason : undefined
      return fail(response, upstream.status, safeMessage || `本机服务清单开发助手返回 HTTP ${upstream.status}。`, safeReason)
    }
    if (!upstream.body || (contentType !== 'application/pdf' && contentType !== 'application/zip')) {
      await upstream.body?.cancel()
      return fail(response, 502, '本机服务清单开发助手返回的文件格式无效。')
    }
    response.setHeader('Content-Type', contentType)
    const disposition = upstream.headers.get('content-disposition')
    if (disposition && !disposition.includes(key) && !disposition.includes(authorization.slice(7))) {
      response.setHeader('Content-Disposition', disposition)
    }
    await pipeline(Readable.from(upstream.body), response)
  } finally {
    clearTimeout(timer)
    response.off('close', abort)
  }
}

export function invoiceDevPlugin(): Plugin {
  return {
    name: 'local-invoice-service-list',
    apply: 'serve',
    configureServer(server) {
      const trustedOrigins = new Set(parseTrustedRelayOrigins(server.config.env.VITE_GAOGE_CODEX_RELAY_ORIGINS))
      const handle: Connect.NextHandleFunction = (request, response, next) => {
        if (request.url !== prefix && !request.url?.startsWith(`${prefix}/`)) return next()
        void forward(request, response, trustedOrigins).catch(() => {
          if (!response.headersSent && !response.destroyed) {
            fail(response, 502, '本机服务清单开发助手连接失败，请确认助手正在本机 4188 端口运行后重试。')
          } else {
            response.destroy()
          }
        })
      }
      // Vite installs CORS before configureServer hooks. Handle this private route before its preflight responder.
      server.middlewares.stack.unshift({ route: '', handle })
    },
  }
}
