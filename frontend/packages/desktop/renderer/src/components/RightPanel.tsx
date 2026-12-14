import { useState } from 'react'
import {
  FolderOpen,
  FolderPlus,
  Globe,
  Monitor,
  OctagonX,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  ExternalLink,
  Unplug,
  X,
} from 'lucide-react'
import type { ApiClient, ExecutionTargetType } from '@cubeplex/core'
import type { BridgeStateSnapshot, DesktopLocale, DesktopPlatform } from '@shared/types'
import { ArtifactsPanel } from './ArtifactsPanel'

export type RightPanelTab = 'environment' | 'artifacts'

interface RightPanelProps {
  tab: RightPanelTab
  onChangeTab: (tab: RightPanelTab) => void
  onClose: () => void
  executionTarget: ExecutionTargetType
  deviceId: string | null
  bridgeState: BridgeStateSnapshot
  onAddRoot: () => void
  onRemoveRoot: (rootId: string) => void
  onRevealPath: (targetPath: string) => void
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
  locale?: DesktopLocale
  onOpenExternalUrl: (url: string) => void
}

export function RightPanel({
  tab,
  onChangeTab,
  onClose,
  executionTarget,
  deviceId,
  bridgeState,
  onAddRoot,
  onRemoveRoot,
  onRevealPath,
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
  locale = 'en',
  onOpenExternalUrl,
}: RightPanelProps) {
  const [envSubTab, setEnvSubTab] = useState<'files' | 'browser' | 'computer'>('files')
  const statusColor =
    bridgeState.status === 'connected'
      ? 'bg-emerald-500'
      : bridgeState.status === 'connecting'
        ? 'bg-amber-500'
        : 'bg-muted-foreground'

  return (
    <aside
      className={`flex shrink-0 flex-col border-l border-border bg-sidebar transition-[width] ${
        tab === 'artifacts' ? 'w-[380px]' : 'w-[320px]'
      }`}
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onChangeTab('environment')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === 'environment'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {executionTarget === 'desktop_device'
              ? platform === 'windows'
                ? 'This PC'
                : 'This Mac'
              : 'Cloud Sandbox'}
          </button>
          <button
            type="button"
            onClick={() => onChangeTab('artifacts')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === 'artifacts'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Artifacts
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 text-xs">
        {tab === 'environment' ? (
          <div className="space-y-4">
            {/* Local Bridge connection + Emergency Kill Switch */}
            <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <span className={`size-2 rounded-full ${statusColor}`} />
                  <span>Local Bridge</span>
                </div>
                <span className="font-mono text-[11px] capitalize text-muted-foreground">
                  {bridgeState.status}
                </span>
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                Device: {deviceId ?? 'unpaired'}
              </div>
              {bridgeState.killSwitchActive ? (
                <button
                  type="button"
                  onClick={onResumeKillSwitch}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Play className="size-3.5" />
                  <span>Resume Local Access</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onTriggerKillSwitch}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10"
                >
                  <OctagonX className="size-3.5" />
                  <span>Emergency Stop ({platform === 'windows' ? 'Ctrl+Shift+.' : '⌘⇧.'})</span>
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
                Files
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
                Browser ({bridgeState.browser.authorizedTabs.length})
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
                Computer
              </button>
            </div>

            {envSubTab === 'computer' ? (
              <div className="space-y-3">
                <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <Monitor className="size-3.5" />
                      <span>Desktop GUI Control</span>
                    </div>
                    <button
                      type="button"
                      aria-pressed={bridgeState.gui.enabled}
                      onClick={() => onToggleGuiEnabled(!bridgeState.gui.enabled)}
                      disabled={!bridgeState.gui.available}
                      className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                        bridgeState.gui.enabled
                          ? 'bg-primary text-primary-foreground'
                          : 'border border-border bg-muted text-foreground hover:bg-muted/80'
                      }`}
                    >
                      {bridgeState.gui.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Uses background accessibility automation by default without stealing your mouse
                    cursor or window focus.
                  </p>
                  <div className="flex items-center justify-between border-t border-border pt-2">
                    <span className="font-mono text-[11px] text-muted-foreground">
                      agent-desktop: {bridgeState.gui.available ? 'ready' : 'not found'}
                    </span>
                    <button
                      type="button"
                      onClick={onRefreshGuiStatus}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                    >
                      <RefreshCw className="size-3" />
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>

                {platform === 'macos' && (
                  <div className="space-y-2 rounded-md border border-border bg-card p-3">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <ShieldCheck className="size-3.5" />
                      <span>macOS Permissions</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-foreground">Accessibility</div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {bridgeState.gui.permissions.accessibility}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenPrivacySettings('accessibility')}
                        className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
                      >
                        Open Settings
                      </button>
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-foreground">Screen Recording</div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {bridgeState.gui.permissions.screenRecording}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenPrivacySettings('screen')}
                        className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
                      >
                        Open Settings
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : envSubTab === 'browser' ? (
              <div className="space-y-3">
                <div className="space-y-1.5 rounded-md border border-border bg-card p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-foreground">Extension Relay</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {bridgeState.browser.connected ? 'connected' : 'waiting'}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    Port: {bridgeState.browser.relayPort ?? 'starting…'}
                  </div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    Token: {bridgeState.browser.pairingToken}
                  </div>
                  {bridgeState.browser.authorizedTabs.length > 0 && (
                    <button
                      type="button"
                      onClick={onDisconnectAllBrowserTabs}
                      className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-destructive hover:bg-muted"
                    >
                      <Unplug className="size-3.5" />
                      <span>Disconnect All Tabs</span>
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Authorized Tabs
                  </div>
                  {bridgeState.browser.authorizedTabs.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                      No browser tabs authorized. Pair the CubePlex Browser Relay extension and
                      approve a tab to let agents inspect or interact with it.
                    </p>
                  ) : (
                    bridgeState.browser.authorizedTabs.map((t) => (
                      <div
                        key={t.tabId}
                        className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-foreground">
                              {t.title || t.url}
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {t.url}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onDisconnectBrowserTab(t.tabId)}
                          aria-label={`Disconnect ${t.title || t.tabId}`}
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
                {/* Changed in this task (prioritized above Authorized Folders per spec) */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Changed in this task
                  </div>
                  {bridgeState.changedFiles.length === 0 ? (
                    <p className="rounded-md border border-border px-3 py-2 text-muted-foreground">
                      No local files modified yet.
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {bridgeState.changedFiles.slice(0, 10).map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => onRevealPath(f.path)}
                          className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left hover:bg-muted"
                        >
                          <span className="truncate font-mono text-[11px] text-foreground">
                            {f.path}
                          </span>
                          <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Authorized Folders */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      Authorized Folders
                    </span>
                    <button
                      type="button"
                      onClick={onAddRoot}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <FolderPlus className="size-3.5" />
                      <span>Add Folder</span>
                    </button>
                  </div>
                  {bridgeState.roots.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                      No folders authorized yet. Add a folder to let agents read, edit, and run
                      commands inside it.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {bridgeState.roots.map((root) => (
                        <div
                          key={root.id}
                          className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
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
                          <button
                            type="button"
                            onClick={() => onRemoveRoot(root.id)}
                            aria-label={`Remove ${root.label}`}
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
        ) : (
          <ArtifactsPanel
            key={conversationId ?? 'none'}
            apiClient={apiClient}
            baseUrl={baseUrl}
            conversationId={conversationId}
            refreshKey={artifactsRefreshKey}
            locale={locale}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        )}
      </div>
    </aside>
  )
}
