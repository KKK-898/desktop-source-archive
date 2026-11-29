import { getApiKeys } from './api'

function describeEndpoints(status: GaogeClaudeRelayStatus, groupId: number) {
  const { code, desktop, sameCredential } = status
  if (desktop.route === 'unsupported' && code.route === 'current') {
    if (!code.groupId || !groupId) return 'Code 已配置，分组待确认'
    return code.groupId === groupId ? 'Code 已匹配当前分组' : 'Code 已配置其他分组'
  }
  if (code.route === 'current' && desktop.route === 'current') {
    if (!sameCredential) return '双端线路一致，凭据不同'
    if (!groupId || !code.groupId || !desktop.groupId) return '双端线路一致，分组待确认'
    if (code.groupId !== groupId || desktop.groupId !== groupId) return '双端已配置其他分组'
    return '双端已匹配当前分组'
  }
  if (code.route === 'unknown' || desktop.route === 'unknown') return '部分配置无法读取'
  if (code.route === 'incomplete' || desktop.route === 'incomplete') return '本机配置不完整'
  if (code.route === 'none' && (desktop.route === 'none' || desktop.route === 'unsupported')) return '未写入中转配置'
  if (code.route === 'other' || desktop.route === 'other') return '检测到其他线路'
  return code.route === 'current' ? '仅 Claude Code 已配置' : '仅 Claude Desktop 已配置'
}

export function describeClaudeRelay(status: GaogeClaudeRelayStatus | null, groupId: number) {
  const endpoints = status ? [status.code, status.desktop].filter(side => side.route !== 'unsupported') : []
  const canDisable = endpoints.some(side => side.managed && side.route !== 'none') &&
    endpoints.every(side => side.route !== 'unknown')
  return {
    label: status ? describeEndpoints(status, groupId) : '无法读取本机配置',
    canDisable,
    hasExternalRoute: endpoints.some(side => !side.managed && ['current', 'other', 'incomplete'].includes(side.route)),
  }
}

export async function getClaudeKeyGroups(token: string) {
  const keyGroups: Record<string, number> = {}
  const encoder = new TextEncoder()
  let page = 1
  while (true) {
    const result = await getApiKeys(token, { page, pageSize: 100, status: 'active' })
    await Promise.all(result.items.map(async (item) => {
      if (!item.key || !item.group_id || item.status !== 'active') return
      const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(item.key.trim()))
      const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
      keyGroups[digest] = item.group_id
    }))
    if (!result.items.length || page >= result.pages || page * result.page_size >= result.total) break
    page++
  }
  return keyGroups
}
