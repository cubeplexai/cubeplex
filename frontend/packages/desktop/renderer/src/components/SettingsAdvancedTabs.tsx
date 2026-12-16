import type { ReactNode } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Keyboard,
  Lock,
  RefreshCw,
  Shield,
  SlidersHorizontal,
} from 'lucide-react'
import type {
  DesktopApprovalMode,
  DesktopLocale,
  DesktopPlatform,
  DesktopUpdateState,
  DesktopUpdateStatus,
} from '@shared/types'

export type { DesktopUpdateState, DesktopUpdateStatus }
export type SettingsTabId = 'general' | 'shortcuts' | 'security' | 'updates'

export interface SettingsNavRailProps {
  activeTab: SettingsTabId
  onSelectTab: (tab: SettingsTabId) => void
  locale?: DesktopLocale
  hasUpdateAvailable?: boolean
}

export interface SettingsShortcutsPaneProps {
  platform: DesktopPlatform
  locale?: DesktopLocale
}

export interface SettingsSecurityPaneProps {
  platform: DesktopPlatform
  locale?: DesktopLocale
  approvalMode?: DesktopApprovalMode
  onChangeApprovalMode?: (mode: DesktopApprovalMode) => void | Promise<void>
  killSwitchActive?: boolean
}

export interface SettingsUpdatesPaneProps {
  currentVersion: string
  updateState?: DesktopUpdateState
  onCheckForUpdates?: () => void | Promise<void>
  onDownloadUpdate?: () => void | Promise<void>
  onQuitAndInstall?: () => void | Promise<void>
  hasActiveRuns?: boolean
  locale?: DesktopLocale
  platform: DesktopPlatform
}

const NAV_COPY = {
  en: {
    general: 'General',
    shortcuts: 'Shortcuts',
    security: 'Security',
    updates: 'Updates',
  },
  zh: {
    general: '通用',
    shortcuts: '快捷键',
    security: '安全策略',
    updates: '软件更新',
  },
} as const

export function SettingsNavRail({
  activeTab,
  onSelectTab,
  locale = 'en',
  hasUpdateAvailable = false,
}: SettingsNavRailProps) {
  const labels = NAV_COPY[locale]
  const items: Array<{ id: SettingsTabId; label: string; icon: ReactNode; badge?: boolean }> = [
    { id: 'general', label: labels.general, icon: <SlidersHorizontal className="size-3.5" /> },
    { id: 'shortcuts', label: labels.shortcuts, icon: <Keyboard className="size-3.5" /> },
    { id: 'security', label: labels.security, icon: <Shield className="size-3.5" /> },
    {
      id: 'updates',
      label: labels.updates,
      icon: <Download className="size-3.5" />,
      badge: hasUpdateAvailable,
    },
  ]

  return (
    <nav
      aria-label={locale === 'zh' ? '设置分类' : 'Settings sections'}
      className="w-40 shrink-0 space-y-1 border-r border-border p-2"
    >
      {items.map((item) => {
        const active = activeTab === item.id
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectTab(item.id)}
            aria-current={active ? 'page' : undefined}
            className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-xs font-medium transition-colors ${
              active
                ? 'bg-primary/10 text-primary'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            <span className="flex items-center gap-2">
              {item.icon}
              <span>{item.label}</span>
            </span>
            {item.badge ? (
              <span
                className="size-2 rounded-full bg-primary"
                aria-label={locale === 'zh' ? '有可用更新' : 'Update available'}
              />
            ) : null}
          </button>
        )
      })}
    </nav>
  )
}

interface ShortcutItem {
  id: string
  labelEn: string
  labelZh: string
  descEn: string
  descZh: string
  keysMac: string[]
  keysWin: string[]
  isGlobal?: boolean
}

const SHORTCUTS: ShortcutItem[] = [
  {
    id: 'kill-switch',
    labelEn: 'Emergency Kill Switch',
    labelZh: '紧急熔断停止',
    descEn: 'Immediately stops local shell, browser, and GUI automation.',
    descZh: '立即中止本地终端、浏览器和桌面 GUI 自动化操作。',
    keysMac: ['⌘', '⇧', '.'],
    keysWin: ['Ctrl', 'Shift', '.'],
    isGlobal: true,
  },
  {
    id: 'new-chat',
    labelEn: 'New conversation',
    labelZh: '新建对话',
    descEn: 'Start a fresh chat thread in the current workspace.',
    descZh: '在当前工作区发起新的对话。',
    keysMac: ['⌘', 'N'],
    keysWin: ['Ctrl', 'N'],
  },
  {
    id: 'search',
    labelEn: 'Search conversations',
    labelZh: '搜索对话',
    descEn: 'Quickly jump to any past conversation.',
    descZh: '快速定位并切换历史对话。',
    keysMac: ['⌘', 'K'],
    keysWin: ['Ctrl', 'K'],
  },
  {
    id: 'settings',
    labelEn: 'Open Settings',
    labelZh: '打开设置',
    descEn: 'Open this Desktop Settings dialog.',
    descZh: '打开桌面端设置弹窗。',
    keysMac: ['⌘', ','],
    keysWin: ['Ctrl', ','],
  },
  {
    id: 'send',
    labelEn: 'Send message',
    labelZh: '发送消息',
    descEn: 'Submit prompt from the composer input.',
    descZh: '发送输入框中的消息。',
    keysMac: ['Enter'],
    keysWin: ['Enter'],
  },
  {
    id: 'newline',
    labelEn: 'Insert newline',
    labelZh: '换行',
    descEn: 'Add a line break without sending.',
    descZh: '在输入框中换行而不发送。',
    keysMac: ['⇧', 'Enter'],
    keysWin: ['Shift', 'Enter'],
  },
]

export function SettingsShortcutsPane({ platform, locale = 'en' }: SettingsShortcutsPaneProps) {
  const isZh = locale === 'zh'
  const isMac = platform === 'macos'

  return (
    <div className="space-y-3 text-xs">
      <div>
        <h4 className="font-semibold text-foreground">
          {isZh ? '键盘快捷键' : 'Keyboard Shortcuts'}
        </h4>
        <p className="mt-0.5 text-muted-foreground">
          {isZh
            ? `当前平台：${isMac ? 'macOS' : 'Windows'}。带“全局”标记的快捷键在后台也可触发。`
            : `Showing bindings for ${isMac ? 'macOS' : 'Windows'}. Global shortcuts work even when CubePlex is in the background.`}
        </p>
      </div>

      <div className="divide-y divide-border rounded-md border border-border">
        {SHORTCUTS.map((item) => {
          const keys = isMac ? item.keysMac : item.keysWin
          return (
            <div key={item.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span>{isZh ? item.labelZh : item.labelEn}</span>
                  {item.isGlobal ? (
                    <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                      {isZh ? '全局' : 'Global'}
                    </span>
                  ) : null}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {isZh ? item.descZh : item.descEn}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {keys.map((key) => (
                  <kbd
                    key={`${item.id}-${key}`}
                    className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
                  >
                    {key}
                  </kbd>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface ProtectedPathEntry {
  path: string
  labelEn: string
  labelZh: string
}

function getProtectedPaths(platform: DesktopPlatform): ProtectedPathEntry[] {
  const common: ProtectedPathEntry[] = [
    {
      path: '~/.ssh',
      labelEn: 'SSH private keys and host config',
      labelZh: 'SSH 私钥与主机配置',
    },
    {
      path: '~/.aws',
      labelEn: 'AWS credentials and CLI profiles',
      labelZh: 'AWS 凭证与配置文件',
    },
    {
      path: '~/.gnupg',
      labelEn: 'GPG keyrings and signing keys',
      labelZh: 'GPG 密钥环与签名密钥',
    },
  ]

  if (platform === 'macos') {
    return [
      ...common,
      {
        path: '~/Library/Keychains',
        labelEn: 'macOS Keychains',
        labelZh: 'macOS 钥匙串 (Keychains)',
      },
      {
        path: '~/Library/Safari, ~/Library/Application Support/{Chrome,Chromium,Edge,Firefox}',
        labelEn: 'Browser cookies, sessions, and profiles',
        labelZh: '浏览器 Cookie、会话与个人资料',
      },
      {
        path: '~/.kube, ~/.docker, ~/.netrc, ~/.npmrc, /etc/shadow, /etc/sudoers',
        labelEn: 'Cluster, registry, and system secrets',
        labelZh: '集群、镜像仓库与系统敏感配置',
      },
    ]
  }

  return [
    ...common,
    {
      path: '%LOCALAPPDATA%\\Microsoft\\Credentials, %APPDATA%\\Microsoft\\Protect',
      labelEn: 'Windows Credentials & DPAPI secrets',
      labelZh: 'Windows 凭据与 DPAPI 密钥',
    },
    {
      path: '%LOCALAPPDATA%\\Google\\Chrome\\User Data, Edge, Firefox',
      labelEn: 'Browser cookies, sessions, and profiles',
      labelZh: '浏览器 Cookie、会话与个人资料',
    },
    {
      path: '~/.kube, ~/.docker, ~/.netrc, ~/.npmrc, NTUSER.DAT',
      labelEn: 'Cluster, registry, and user hive secrets',
      labelZh: '集群、镜像仓库与系统敏感配置',
    },
  ]
}

export function SettingsSecurityPane({
  platform,
  locale = 'en',
  approvalMode,
  onChangeApprovalMode,
  killSwitchActive = false,
}: SettingsSecurityPaneProps) {
  const isZh = locale === 'zh'
  const protectedPaths = getProtectedPaths(platform)

  const matrixRows = [
    {
      level: 'L0',
      badgeClass: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      scopeEn: 'Read-only (list/read authorized files, inspect browser state)',
      scopeZh: '只读操作（读取授权目录文件、查看页面状态）',
      askEn: 'Auto-allow',
      askZh: '自动放行',
      trustEn: 'Auto-allow',
      trustZh: '自动放行',
      autoEn: 'Auto-allow',
      autoZh: '自动放行',
    },
    {
      level: 'L1',
      badgeClass: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      scopeEn: 'Scoped writes (create/edit files in authorized folders)',
      scopeZh: '受限写入（在授权目录内创建/编辑文件）',
      askEn: 'Ask',
      askZh: '需确认',
      trustEn: 'Auto-allow',
      trustZh: '自动放行',
      autoEn: 'Auto-allow',
      autoZh: '自动放行',
    },
    {
      level: 'L2',
      badgeClass: 'bg-destructive/15 text-destructive',
      scopeEn: 'High impact (shell commands, GUI automation, destructive ops)',
      scopeZh: '高风险操作（终端命令、桌面 GUI 操控、破坏性操作）',
      askEn: 'Ask',
      askZh: '需确认',
      trustEn: 'Ask',
      trustZh: '需确认',
      autoEn: 'Auto-allow',
      autoZh: '自动放行',
    },
  ]

  return (
    <div className="space-y-4 text-xs">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="font-semibold text-foreground">
            {isZh ? '本地执行审批矩阵 (L0 / L1 / L2)' : 'Local Approval Matrix (L0 / L1 / L2)'}
          </h4>
          <p className="mt-0.5 text-muted-foreground">
            {isZh
              ? '所有本地操作均受本地 PolicyEngine 强制校验，仅允许访问已授权目录。'
              : 'Every local bridge call is enforced by PolicyEngine and restricted to authorized folders.'}
          </p>
        </div>
        {approvalMode && onChangeApprovalMode ? (
          <select
            aria-label={isZh ? '审批模式' : 'Approval mode'}
            value={approvalMode}
            onChange={(e) => void onChangeApprovalMode(e.target.value as DesktopApprovalMode)}
            className="shrink-0 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
          >
            <option value="ask">{isZh ? '逐次询问 (Ask)' : 'Ask'}</option>
            <option value="trust_session">
              {isZh ? '信任会话 L1 (Trust Session)' : 'Trust Session'}
            </option>
            <option value="full_auto">{isZh ? '全自动 (Full Auto)' : 'Full Auto'}</option>
          </select>
        ) : null}
      </div>

      {killSwitchActive ? (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>
            {isZh
              ? '紧急熔断已激活：所有本地操作当前已被阻断。'
              : 'Kill switch is active: all local operations are currently blocked.'}
          </span>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-md border border-border">
        <table className="w-full border-collapse text-left text-[11px]">
          <thead className="bg-muted/60 text-muted-foreground">
            <tr>
              <th className="px-2.5 py-2 font-medium">{isZh ? '级别' : 'Risk'}</th>
              <th className="px-2.5 py-2 font-medium">{isZh ? '范围' : 'Operations'}</th>
              <th className="px-2.5 py-2 font-medium">Ask</th>
              <th className="px-2.5 py-2 font-medium">Trust L1</th>
              <th className="px-2.5 py-2 font-medium">Full Auto</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {matrixRows.map((row) => (
              <tr key={row.level}>
                <td className="px-2.5 py-2 align-top">
                  <span
                    className={`inline-block rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${row.badgeClass}`}
                  >
                    {row.level}
                  </span>
                </td>
                <td className="px-2.5 py-2 text-foreground">{isZh ? row.scopeZh : row.scopeEn}</td>
                <td className="px-2.5 py-2 text-muted-foreground">
                  {isZh ? row.askZh : row.askEn}
                </td>
                <td className="px-2.5 py-2 text-muted-foreground">
                  {isZh ? row.trustZh : row.trustEn}
                </td>
                <td className="px-2.5 py-2 text-muted-foreground">
                  {isZh ? row.autoZh : row.autoEn}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Lock className="size-3.5 text-muted-foreground" />
          <span>{isZh ? '永久受保护路径（无条件拒绝）' : 'Unconditionally Protected Paths'}</span>
        </div>
        <p className="text-[11px] text-muted-foreground">
          {isZh
            ? '即使开启全自动模式，Agent 也无法读取、修改或授权以下敏感路径：'
            : 'These sensitive locations are always denied regardless of approval mode or authorized folders:'}
        </p>
        <div className="divide-y divide-border rounded-md border border-border bg-muted/20">
          {protectedPaths.map((entry) => (
            <div key={entry.path} className="px-3 py-2">
              <div className="font-mono text-[11px] text-foreground">{entry.path}</div>
              <div className="text-[11px] text-muted-foreground">
                {isZh ? entry.labelZh : entry.labelEn}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export function SettingsUpdatesPane({
  currentVersion,
  updateState,
  onCheckForUpdates,
  onDownloadUpdate,
  onQuitAndInstall,
  hasActiveRuns = false,
  locale = 'en',
  platform,
}: SettingsUpdatesPaneProps) {
  const isZh = locale === 'zh'
  const status: DesktopUpdateStatus = updateState?.status ?? 'idle'
  const version = updateState?.currentVersion ?? currentVersion
  const isBusy = status === 'checking' || status === 'downloading'

  const renderStatusText = () => {
    switch (status) {
      case 'checking':
        return isZh ? '正在检查更新…' : 'Checking for updates…'
      case 'available':
        return isZh
          ? `发现新版本 v${updateState?.availableVersion ?? ''}`
          : `Update available: v${updateState?.availableVersion ?? ''}`
      case 'downloading':
        return isZh
          ? `正在下载更新 (${updateState?.progress ?? 0}%)…`
          : `Downloading update (${updateState?.progress ?? 0}%)…`
      case 'downloaded':
        if (updateState?.deferredForActiveRun || hasActiveRuns) {
          return isZh
            ? `v${updateState?.availableVersion ?? ''} 已下载，等待当前运行结束后安装。`
            : `v${updateState?.availableVersion ?? ''} is ready. Restart is deferred while an agent run is active.`
        }
        return isZh
          ? `v${updateState?.availableVersion ?? ''} 已下载，重启后生效。`
          : `v${updateState?.availableVersion ?? ''} downloaded and ready to install.`
      case 'up_to_date':
        return isZh ? '当前已是最新版本。' : 'You are on the latest version.'
      case 'unsupported':
        return isZh
          ? '开发版或未签名构建不支持应用内自动更新。'
          : 'In-app auto-updates are disabled in unsigned or development builds.'
      case 'error':
        return isZh
          ? `检查更新失败：${updateState?.error ?? '未知错误'}`
          : `Update error: ${updateState?.error ?? 'Unknown error'}`
      case 'idle':
      default:
        return isZh ? '点击下方按钮检查新版本。' : 'Click below to check for available updates.'
    }
  }

  return (
    <div className="space-y-4 text-xs">
      <div>
        <h4 className="font-semibold text-foreground">{isZh ? '软件更新' : 'Software Updates'}</h4>
        <p className="mt-0.5 text-muted-foreground">
          {isZh
            ? `CubePlex Desktop (${platform === 'macos' ? 'macOS' : 'Windows'})`
            : `CubePlex Desktop for ${platform === 'macos' ? 'macOS' : 'Windows'}`}
        </p>
      </div>

      <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">{isZh ? '当前版本' : 'Current version'}</span>
          <span className="font-mono font-semibold text-foreground">v{version}</span>
        </div>

        <div className="flex items-start gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-foreground">
          {status === 'up_to_date' || status === 'downloaded' ? (
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
          ) : status === 'error' ? (
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
          ) : (
            <RefreshCw
              className={`mt-0.5 size-3.5 shrink-0 text-muted-foreground ${
                isBusy ? 'animate-spin' : ''
              }`}
            />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div>{renderStatusText()}</div>
            {status === 'downloading' && typeof updateState?.progress === 'number' ? (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${Math.max(0, Math.min(100, updateState.progress))}%` }}
                />
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isBusy || !onCheckForUpdates}
            onClick={() => void onCheckForUpdates?.()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className={`size-3.5 ${status === 'checking' ? 'animate-spin' : ''}`} />
            <span>{isZh ? '检查更新' : 'Check for Updates'}</span>
          </button>

          {status === 'available' && onDownloadUpdate ? (
            <button
              type="button"
              onClick={() => void onDownloadUpdate()}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <Download className="size-3.5" />
              <span>{isZh ? '下载更新' : 'Download Update'}</span>
            </button>
          ) : null}

          {status === 'downloaded' && onQuitAndInstall ? (
            <button
              type="button"
              onClick={() => void onQuitAndInstall()}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <span>
                {hasActiveRuns
                  ? isZh
                    ? '运行结束后重启安装'
                    : 'Install After Active Run'
                  : isZh
                    ? '重启并安装'
                    : 'Restart & Install'}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
