import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Globe,
  Monitor,
  OctagonX,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Unplug,
  X,
} from 'lucide-react'
import type { ApiClient, BackgroundTask, ExecutionTargetType, Message } from '@cubeplex/core'
import type { BridgeStateSnapshot, DesktopLocale, DesktopPlatform } from '@shared/types'
import { t } from '../lib/i18n'
import { te } from '../lib/i18nExtended'
import { extractTaskFileChanges } from '../lib/taskFileChanges'
import { ArtifactsPanel } from './ArtifactsPanel'
import { BackgroundTasksPanel } from './BackgroundTasksPanel'
import { CloudSandboxPanel, type CloudSandboxTab } from './CloudSandboxPanel'
import {
  LocalFileTree,
  type LocalFileMentionTarget,
  type LocalFilePreviewResult,
  type LocalFileTreeEntry,
} from './LocalFileTree'
import { LocalTaskChangesPanel } from './LocalTaskChangesPanel'

export type RightPanelTab = 'environment' | 'artifacts' | 'tasks'

interface RightPanelProps {
  tab: RightPanelTab
  onChangeTab: (tab: RightPanelTab) => void
  onClose: () => void
  executionTarget: ExecutionTargetType
  deviceId: string | null
  bridgeState: BridgeStateSnapshot
  messages?: Message[]
  workspaceId?: string | null
  onAddRoot: () => void
  onRemoveRoot: (rootId: string) => void
  onRevealPath: (targetPath: string) => void
  onOpenTerminal?: (targetPath: string) => void
  onTriggerKillSwitch: () => void
  onResumeKillSwitch: () => void
  onDisconnectBrowserTab: (tabId: string) => void
  onDisconnectAllBrowserTabs: () => void
  onToggleGuiEnabled: (enabled: boolean) => void
  onRefreshGuiStatus: () => void
  onOpenPrivacySettings: (pane: 'accessibility' | 'screen') => void
  platform: DesktopPlatform
  apiClient: ApiClient | null
  baseUrl: string
  conversationId: string | null
  artifactsRefreshKey: number
  selectedArtifactId?: string | null
  backgroundTasksCount?: number
  onBackgroundTasksChanged?: (tasks: BackgroundTask[]) => void
  locale?: DesktopLocale
  onOpenExternalUrl: (url: string) => void
  onListDir?: (dirPath: string) => Promise<LocalFileTreeEntry[]>
  onReadFilePreview?: (filePath: string) => Promise<LocalFilePreviewResult>
  onMentionFile?: (target: LocalFileMentionTarget) => void
  onRevertFile?: (filePath: string) => void | Promise<void>
  cloudSandboxTab?: CloudSandboxTab
  onChangeCloudSandboxTab?: (tab: CloudSandboxTab) => void
}

const MIN_PANEL_WIDTH = 280
const MAX_PANEL_WIDTH = 640

export function RightPanel({
  tab,
  onChangeTab,
  onClose,
  executionTarget,
  deviceId,
  bridgeState,
  messages = [],
  workspaceId = null,
  onAddRoot,
  onRemoveRoot,
  onRevealPath,
  onOpenTerminal,
  onTriggerKillSwitch,
  onResumeKillSwitch,
  onDisconnectBrowserTab,
  onDisconnectAllBrowserTabs,
  onToggleGuiEnabled,
  onRefreshGuiStatus,
  onOpenPrivacySettings,
  platform,
  apiClient,
  baseUrl,
  conversationId,
  artifactsRefreshKey,
  selectedArtifactId = null,
  backgroundTasksCount = 0,
  onBackgroundTasksChanged,
  locale = 'en',
  onOpenExternalUrl,
  onListDir,
  onReadFilePreview,
  onMentionFile,
  onRevertFile,
  cloudSandboxTab = 'files',
  onChangeCloudSandboxTab,
}: RightPanelProps) {
  const [envSubTab, setEnvSubTab] = useState<'files' | 'browser' | 'computer'>('files')
  const [panelWidth, setPanelWidth] = useState<number>(360)
  const [copiedPairingUri, setCopiedPairingUri] = useState(false)
  const [refreshingGui, setRefreshingGui] = useState(false)
  const [checkpointPaths, setCheckpointPaths] = useState<Set<string> | undefined>(undefined)
  const draggingRef = useRef(false)

  useEffect(() => {
    if (executionTarget !== 'desktop_device' || !window.cubeplexDesktop?.checkpoints) return
    let active = true
    const normalizePathKey = (raw: string): string => {
      let s = raw.replace(/\\/g, '/')
      if (platform === 'macos') {
        s = s.replace(/^\/private\/(var|tmp|etc)\//i, '/$1/')
      }
      return platform === 'macos' || platform === 'windows' ? s.toLowerCase() : s
    }
    void window.cubeplexDesktop.checkpoints
      .list()
      .then((list) => {
        if (!active) return
        setCheckpointPaths(new Set<string>(list.map((cp) => normalizePathKey(cp.path))))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [executionTarget, platform, bridgeState.changedFiles, messages.length])

  useEffect(() => {
    if (
      tab === 'environment' &&
      executionTarget === 'cloud_sandbox' &&
      (cloudSandboxTab === 'browser' || cloudSandboxTab === 'terminal')
    ) {
      setPanelWidth((prev) => {
        const comfortable = Math.min(680, Math.max(520, Math.round(window.innerWidth * 0.5)))
        return prev < comfortable ? comfortable : prev
      })
    }
  }, [tab, executionTarget, cloudSandboxTab])

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!draggingRef.current) return
      const dynamicMax = Math.max(MAX_PANEL_WIDTH, Math.round(window.innerWidth * 0.72))
      const next = Math.min(dynamicMax, Math.max(MIN_PANEL_WIDTH, window.innerWidth - e.clientX))
      setPanelWidth(next)
    }
    const onMouseUp = () => {
      if (!draggingRef.current) return
      draggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [])

  const taskFileChanges = useMemo(() => {
    const allChanges = extractTaskFileChanges(messages)
    const rootPaths = bridgeState.roots.map((r) => r.path.replace(/[\\/]+$/, ''))
    const caseInsensitive = platform === 'macos' || platform === 'windows'
    const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p)
    const hasWorkspaceRoot = rootPaths.some((r) => norm(r) === '/workspace')
    const isAbs = (p: string) => p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)
    const sep = platform === 'windows' ? '\\' : '/'
    const normalizeResolved = (raw: string): string => {
      const parts = raw.replace(/\\/g, '/').split('/')
      const stack: string[] = []
      const hasLeadingSlash = raw.startsWith('/')
      for (const seg of parts) {
        if (!seg || seg === '.') continue
        if (seg === '..') {
          if (stack.length > 0 && !(stack.length === 1 && /^[a-zA-Z]:$/.test(stack[0]))) {
            stack.pop()
          }
        } else {
          stack.push(seg)
        }
      }
      const joined = stack.join(sep)
      return hasLeadingSlash ? `${sep}${joined}` : joined
    }
    const isWithinRoots = (candidate: string): boolean => {
      if (rootPaths.length === 0) return true
      const nc = norm(candidate)
      return rootPaths.some((root) => {
        const nr = norm(normalizeResolved(root))
        return nc === nr || nc.startsWith(`${nr}${sep}`)
      })
    }

    const seen = new Set<string>()
    const result = []
    for (const item of allChanges) {
      const p = item.path
      if (!hasWorkspaceRoot && (p === '/workspace' || p.startsWith('/workspace/'))) {
        continue
      }
      let resolvedPath: string
      if (isAbs(p)) {
        resolvedPath = normalizeResolved(p)
      } else if (rootPaths.length > 0) {
        resolvedPath = normalizeResolved(`${rootPaths[0]}/${p}`)
      } else {
        continue
      }
      if (!isWithinRoots(resolvedPath)) continue
      const key = norm(resolvedPath)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(resolvedPath === item.path ? item : { ...item, path: resolvedPath })
    }
    return result
  }, [messages, bridgeState.roots, platform])

  const statusColor =
    bridgeState.status === 'connected'
      ? 'bg-success-solid'
      : bridgeState.status === 'connecting'
        ? 'bg-warning-solid'
        : 'bg-muted-foreground'

  const statusLabel =
    bridgeState.status === 'connected'
      ? te(locale, 'statusConnected')
      : bridgeState.status === 'connecting'
        ? te(locale, 'statusConnecting')
        : te(locale, 'statusDisconnected')

  const envLabel =
    executionTarget === 'desktop_device'
      ? platform === 'windows'
        ? te(locale, 'thisPc')
        : te(locale, 'thisMac')
      : te(locale, 'cloudSandbox')

  return (
    <aside
      style={{ width: `${panelWidth}px` }}
      className="relative flex shrink-0 flex-col border-l border-border bg-sidebar"
    >
      {/* Left-edge drag resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        onMouseDown={(e) => {
          e.preventDefault()
          draggingRef.current = true
          document.body.style.cursor = 'col-resize'
          document.body.style.userSelect = 'none'
        }}
        className="absolute bottom-0 left-0 top-0 z-20 w-1 cursor-col-resize transition-colors hover:bg-primary/40"
      />

      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onChangeTab('environment')}
            className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              tab === 'environment'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {envLabel}
          </button>
          <button
            type="button"
            onClick={() => onChangeTab('artifacts')}
            className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              tab === 'artifacts'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {t(locale, 'artifacts')}
          </button>
          <button
            type="button"
            onClick={() => onChangeTab('tasks')}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              tab === 'tasks'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <span>{te(locale, 'backgroundTasks')}</span>
            {backgroundTasksCount > 0 && (
              <span className="rounded-full bg-primary/15 px-1.5 font-mono text-[10px] text-primary">
                {backgroundTasksCount}
              </span>
            )}
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={te(locale, 'closePanel')}
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      <div
        className={
          tab === 'environment' && executionTarget === 'cloud_sandbox'
            ? 'flex min-h-0 flex-1 flex-col overflow-hidden text-xs'
            : 'flex-1 overflow-y-auto p-4 text-xs'
        }
      >
        {tab === 'tasks' ? (
          <BackgroundTasksPanel
            apiClient={apiClient}
            conversationId={conversationId}
            refreshKey={artifactsRefreshKey}
            locale={locale}
            onTasksChanged={onBackgroundTasksChanged}
          />
        ) : tab === 'artifacts' ? (
          <ArtifactsPanel
            key={conversationId ?? 'none'}
            apiClient={apiClient}
            baseUrl={baseUrl}
            conversationId={conversationId}
            refreshKey={artifactsRefreshKey}
            selectedArtifactId={selectedArtifactId}
            locale={locale}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        ) : executionTarget === 'cloud_sandbox' ? (
          <CloudSandboxPanel
            apiClient={apiClient}
            baseUrl={baseUrl}
            workspaceId={workspaceId}
            conversationId={conversationId}
            activeTab={cloudSandboxTab}
            onChangeTab={onChangeCloudSandboxTab}
            refreshKey={artifactsRefreshKey}
            locale={locale}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        ) : (
          <div className="space-y-4">
            {/* Local Bridge connection + Emergency Kill Switch */}
            <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <span className={`size-2 rounded-full ${statusColor}`} />
                  <span>{te(locale, 'localBridge')}</span>
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">{statusLabel}</span>
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {te(locale, 'deviceLabel')}: {deviceId ?? te(locale, 'deviceUnpaired')}
              </div>
              {bridgeState.killSwitchActive ? (
                <button
                  type="button"
                  onClick={onResumeKillSwitch}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Play className="size-3.5" />
                  <span>{te(locale, 'resumeLocalAccess')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onTriggerKillSwitch}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10"
                >
                  <OctagonX className="size-3.5" />
                  <span>
                    {te(locale, 'emergencyStop')} ({platform === 'windows' ? 'Ctrl+Shift+.' : '⌘⇧.'}
                    )
                  </span>
                </button>
              )}
            </div>

            {/* Sub-tabs: Files | Browser | Computer */}
            <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5">
              <button
                type="button"
                onClick={() => setEnvSubTab('files')}
                className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                  envSubTab === 'files'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {te(locale, 'envTabFiles')}
              </button>
              <button
                type="button"
                onClick={() => setEnvSubTab('browser')}
                className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                  envSubTab === 'browser'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {te(locale, 'envTabBrowser')} ({bridgeState.browser.authorizedTabs.length})
              </button>
              <button
                type="button"
                onClick={() => setEnvSubTab('computer')}
                className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                  envSubTab === 'computer'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {te(locale, 'envTabComputer')}
              </button>
            </div>

            {envSubTab === 'computer' ? (
              <div className="space-y-3">
                <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <Monitor className="size-3.5" />
                      <span>{te(locale, 'desktopGuiControl')}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-[11px] font-medium ${
                          bridgeState.gui.enabled ? 'text-primary' : 'text-muted-foreground'
                        }`}
                      >
                        {bridgeState.gui.enabled ? te(locale, 'enabled') : te(locale, 'disabled')}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={bridgeState.gui.enabled}
                        aria-label={te(locale, 'desktopGuiControl')}
                        onClick={() => onToggleGuiEnabled(!bridgeState.gui.enabled)}
                        disabled={!bridgeState.gui.available}
                        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-40 ${
                          bridgeState.gui.enabled
                            ? 'border-primary bg-primary'
                            : 'border-border bg-muted'
                        }`}
                      >
                        <span
                          className={`pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
                            bridgeState.gui.enabled ? 'translate-x-4' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {te(locale, 'desktopGuiDesc')}
                  </p>
                  <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
                    <span className="truncate font-mono text-[11px] text-muted-foreground">
                      cubeplex-agent-desktop:{' '}
                      {bridgeState.gui.available
                        ? te(locale, 'guiHelperReady')
                        : te(locale, 'guiHelperNotFound')}
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      {bridgeState.gui.binaryPath && (
                        <button
                          type="button"
                          onClick={() => onRevealPath(bridgeState.gui.binaryPath!)}
                          title={bridgeState.gui.binaryPath}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline"
                        >
                          <FolderOpen className="size-3" />
                          <span>{locale === 'zh' ? '定位文件' : 'Reveal'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={refreshingGui}
                        onClick={() => {
                          setRefreshingGui(true)
                          onRefreshGuiStatus()
                          window.setTimeout(() => setRefreshingGui(false), 450)
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline disabled:opacity-60"
                      >
                        <RefreshCw className={`size-3 ${refreshingGui ? 'animate-spin' : ''}`} />
                        <span>{te(locale, 'refreshStatus')}</span>
                      </button>
                    </div>
                  </div>
                </div>

                {platform === 'macos' && (
                  <div className="space-y-2 rounded-md border border-border bg-card p-3">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <ShieldCheck className="size-3.5" />
                      <span>{te(locale, 'macosPermissions')}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-foreground">
                          {te(locale, 'permissionAccessibility')}
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {bridgeState.gui.permissions.accessibility}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenPrivacySettings('accessibility')}
                        className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
                      >
                        {te(locale, 'openSettings')}
                      </button>
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-foreground">
                          {te(locale, 'permissionScreenRecording')}
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {bridgeState.gui.permissions.screenRecording}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenPrivacySettings('screen')}
                        className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
                      >
                        {te(locale, 'openSettings')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : envSubTab === 'browser' ? (
              <div className="space-y-3">
                <div className="space-y-1.5 rounded-md border border-border bg-card p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-foreground">
                      {te(locale, 'extensionRelay')}
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {bridgeState.browser.connected
                        ? te(locale, 'statusConnected')
                        : te(locale, 'relayWaiting')}
                    </span>
                  </div>

                  {!bridgeState.browser.connected && (
                    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
                      <div className="font-medium text-foreground">
                        {locale === 'zh' ? '2 步快速连接浏览器' : '2-Step Quick Setup'}
                      </div>
                      <ol className="list-decimal space-y-1.5 pl-4 text-[11px] leading-relaxed text-muted-foreground">
                        <li>
                          {locale === 'zh'
                            ? '打开浏览器扩展页，开启「开发者模式」，将扩展文件夹拖入窗口即可安装：'
                            : 'Open your browser extensions page, enable Developer mode, and drag the extension folder into it:'}
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void window.cubeplexDesktop?.bridge
                                  ?.openBrowserExtensionsPage?.()
                                  .catch(() => {})
                              }
                              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                            >
                              <ExternalLink className="size-3" />
                              <span>
                                {locale === 'zh' ? '打开 Chrome 扩展页' : 'Open Extensions Page'}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void window.cubeplexDesktop?.bridge
                                  ?.revealExtensionFolder?.()
                                  .catch(() => {})
                              }
                              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                            >
                              <FolderOpen className="size-3" />
                              <span>
                                {locale === 'zh' ? '显示扩展文件夹' : 'Reveal Extension Folder'}
                              </span>
                            </button>
                          </div>
                        </li>
                        <li>
                          {locale === 'zh'
                            ? '点击浏览器工具栏中的 CubePlex 扩展图标 → 点击「Connect to CubePlex Desktop」，在桌面端弹窗点「允许」即完成免密配对。'
                            : 'Click the CubePlex extension icon → click "Connect to CubePlex Desktop", then click Allow in the popup here (no copy-paste needed).'}
                        </li>
                      </ol>
                    </div>
                  )}

                  <details className="pt-0.5">
                    <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">
                      {locale === 'zh' ? '手动配对信息（端口 / Token）' : 'Manual pairing details'}
                    </summary>
                    <div className="mt-1.5 space-y-1">
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {te(locale, 'relayPort')}:{' '}
                        {bridgeState.browser.relayPort ?? te(locale, 'relayStarting')}
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {te(locale, 'relayToken')}: {bridgeState.browser.pairingToken}
                      </div>
                      {bridgeState.browser.pairingUri && (
                        <div className="flex items-center gap-1.5 pt-1">
                          <div
                            title={bridgeState.browser.pairingUri}
                            className="min-w-0 flex-1 truncate rounded border border-border bg-muted/40 px-2 py-1 font-mono text-[10px] text-muted-foreground"
                          >
                            {bridgeState.browser.pairingUri}
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const uri = bridgeState.browser.pairingUri
                              if (!uri || !navigator.clipboard) return
                              void navigator.clipboard
                                .writeText(uri)
                                .then(() => {
                                  setCopiedPairingUri(true)
                                  setTimeout(() => setCopiedPairingUri(false), 1800)
                                })
                                .catch(() => {})
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-[10px] font-medium text-foreground hover:bg-muted"
                          >
                            {copiedPairingUri ? (
                              <Check className="size-3 text-emerald-500" />
                            ) : (
                              <Copy className="size-3" />
                            )}
                            <span>
                              {copiedPairingUri
                                ? locale === 'zh'
                                  ? '已复制'
                                  : 'Copied'
                                : locale === 'zh'
                                  ? '复制配对链接'
                                  : 'Copy URI'}
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </details>
                  {bridgeState.browser.authorizedTabs.length > 0 && (
                    <button
                      type="button"
                      onClick={onDisconnectAllBrowserTabs}
                      className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-destructive hover:bg-muted"
                    >
                      <Unplug className="size-3.5" />
                      <span>{te(locale, 'disconnectAllTabs')}</span>
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    {te(locale, 'authorizedTabs')}
                  </div>
                  {bridgeState.browser.authorizedTabs.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                      {te(locale, 'noBrowserTabsAuthorized')}
                    </p>
                  ) : (
                    bridgeState.browser.authorizedTabs.map((item) => (
                      <div
                        key={item.tabId}
                        className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-foreground">
                              {item.title || item.url}
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {item.url}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onDisconnectBrowserTab(item.tabId)}
                          aria-label={`${te(locale, 'disconnect')} ${item.title || item.tabId}`}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                        >
                          <Unplug className="size-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <>
                <LocalTaskChangesPanel
                  key={conversationId ?? 'none'}
                  changes={taskFileChanges}
                  fallbackPaths={bridgeState.changedFiles.map((f) => f.path)}
                  availableCheckpointPaths={checkpointPaths}
                  platform={platform}
                  locale={locale}
                  onRevealPath={onRevealPath}
                  onOpenTerminal={onOpenTerminal}
                  onRevertFile={onRevertFile}
                />

                {/* Authorized Folders */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      {te(locale, 'authorizedFolders')}
                    </span>
                    <button
                      type="button"
                      onClick={onAddRoot}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <FolderPlus className="size-3.5" />
                      <span>{te(locale, 'addFolder')}</span>
                    </button>
                  </div>
                  {bridgeState.roots.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                      {te(locale, 'noFoldersAuthorizedDesc')}
                    </p>
                  ) : onListDir ? (
                    <LocalFileTree
                      roots={bridgeState.roots}
                      platform={platform}
                      locale={locale}
                      onListDir={onListDir}
                      onReadFilePreview={onReadFilePreview}
                      onRevealPath={onRevealPath}
                      onOpenTerminal={onOpenTerminal}
                      onRemoveRoot={onRemoveRoot}
                      onMentionFile={onMentionFile}
                    />
                  ) : (
                    <div className="space-y-1.5">
                      {bridgeState.roots.map((root) => (
                        <div
                          key={root.id}
                          className="flex items-center justify-between gap-1.5 rounded-md border border-border bg-card px-2.5 py-2"
                        >
                          <button
                            type="button"
                            onClick={() => onRevealPath(root.path)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">
                                {root.label}
                              </div>
                              <div className="truncate font-mono text-[10px] text-muted-foreground">
                                {root.path}
                              </div>
                            </div>
                          </button>
                          {onOpenTerminal && (
                            <button
                              type="button"
                              onClick={() => onOpenTerminal(root.path)}
                              title={te(locale, 'openInTerminal')}
                              aria-label={`${te(locale, 'openInTerminal')} ${root.label}`}
                              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <Terminal className="size-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onRemoveRoot(root.id)}
                            aria-label={`${te(locale, 'removeItem')} ${root.label}`}
                            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
