export interface CodexConfigurationConfirmation {
  title: string
  message: string
  details: string[]
  confirmText: string
}

type ConfigurationApi = Pick<NonNullable<Window['gaogeDesktop']>,
  'checkCodexConfiguration' | 'recoverCodexConfiguration'>

export async function ensureCodexConfigurationReady(
  api: ConfigurationApi | undefined,
  confirm: (prompt: CodexConfigurationConfirmation) => Promise<boolean>,
) {
  if (!api?.checkCodexConfiguration || !api.recoverCodexConfiguration) {
    throw new Error('当前桌面版本不支持 Codex 配置检查，请更新软件后重试。')
  }
  const check = await api.checkCodexConfiguration()
  if (check.valid && check.issues.length === 0) {
    return { ready: true, recovered: [] as GaogeDesktopCodexConfigurationRecovered[] }
  }
  if (check.valid || check.issues.length === 0) {
    throw new Error('未能确认 Codex 配置状态，已停止操作，请重新检查。')
  }
  const rebuild = check.issues.some((issue) => issue.recoveryKind === 'rebuild')
  const confirmed = await confirm({
    title: rebuild ? '备份并重建 Codex 配置' : '修复 Codex 配置',
    message: rebuild
      ? '检测到 Codex 配置损坏，无法直接恢复。继续后会先保存损坏原件，再重建配置；原配置中的 MCP、插件和自定义设置将暂时停用，需要之后重新设置。认证文件和聊天记录会保留。'
      : '检测到 Codex 配置损坏。继续后会先保存损坏原件，再修复已知错误或恢复最近有效配置；恢复备份时，备份之后的配置修改需要重新设置。认证文件和聊天记录会保留。',
    details: [
      '恢复前会关闭 Codex。取消后不会改动配置，也不会启动 Codex。',
      ...check.issues.map((issue) => `${issue.path}（第 ${issue.line} 行，第 ${issue.column} 列）`),
    ],
    confirmText: rebuild ? '备份并重建配置' : '备份并修复',
  })
  if (!confirmed) return { ready: false, recovered: [] as GaogeDesktopCodexConfigurationRecovered[] }
  const result = await api.recoverCodexConfiguration({
    issues: check.issues.map(({ path, fingerprint }) => ({ path, fingerprint })),
    rebuild,
  })
  const verified = await api.checkCodexConfiguration()
  if (!verified.valid || verified.issues.length !== 0) {
    throw new Error('恢复后配置仍未通过检查，已停止登录或启动。请保留故障原件并联系支持。')
  }
  return { ready: true, recovered: result.recovered }
}
