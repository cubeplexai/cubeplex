export type DesktopPlatform = 'macos' | 'windows'
export type DesktopTheme = 'light' | 'dark' | 'system'
export type DesktopLocale = 'en' | 'zh'

export interface ServerProfile {
  id: string
  label: string
  baseUrl: string
  isDefaultCloud?: boolean
  desktopBridgeEnabled?: boolean
  minDesktopVersion?: string | null
  lastProbedAt?: string | null
}

export interface AuthState {
  authenticated: boolean
  profileId: string
  deviceId: string | null
  sessionId: string | null
  error?: string | null
}

export interface DesktopShortcuts {
  killSwitch: string
  quickEntry: string
}

export const DEFAULT_DESKTOP_SHORTCUTS: DesktopShortcuts = {
  killSwitch: 'CommandOrControl+Shift+.',
  quickEntry: 'Alt+Space',
}

export interface ShortcutRegistrationResult {
  shortcuts: DesktopShortcuts
  errors: Partial<Record<keyof DesktopShortcuts, string>>
}

export interface DesktopSettings {
  hideToTrayOnClose: boolean
  theme: DesktopTheme
  locale: DesktopLocale
  onboardingCompleted: boolean
  openAtLogin?: boolean
  shortcuts?: DesktopShortcuts
}

export type BridgeStatus = 'disconnected' | 'connecting' | 'connected'
export type DesktopApprovalMode = 'ask' | 'trust_session' | 'full_auto'

export interface AuthorizedRoot {
  id: string
  label: string
  path: string
}

export interface ChangedFileItem {
  path: string
  updatedAt: string
}

export interface BrowserTabItem {
  tabId: string
  url: string
  title: string
  active: boolean
}

export interface BrowserBridgeState {
  connected: boolean
  relayPort: number | null
  pairingToken: string
  authorizedTabs: BrowserTabItem[]
}

export type GuiPermissionStatus = 'granted' | 'denied' | 'unknown'

export interface GuiBridgeState {
  enabled: boolean
  available: boolean
  binaryPath: string | null
  permissions: {
    accessibility: GuiPermissionStatus
    screenRecording: GuiPermissionStatus
  }
}

export interface BridgeStateSnapshot {
  status: BridgeStatus
  killSwitchActive: boolean
  approvalMode: DesktopApprovalMode
  roots: AuthorizedRoot[]
  changedFiles: ChangedFileItem[]
  browser: BrowserBridgeState
  gui: GuiBridgeState
}

export type LocalApprovalDecision = 'deny' | 'approve_once' | 'trust_session'

export interface LocalApprovalRequest {
  requestId: string
  riskLevel: 'L1' | 'L2'
  namespace: 'fs' | 'shell' | 'gui'
  method: string
  target: string
  summary: string
  allowTrustL1: boolean
}

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up_to_date'
  | 'error'
  | 'unsupported'

export interface DesktopUpdateState {
  status: DesktopUpdateStatus
  currentVersion: string
  availableVersion?: string | null
  progress?: number | null
  error?: string | null
  deferredForActiveRun?: boolean
}

export interface DesktopNotificationRequest {
  kind: 'hitl_approval' | 'local_approval' | 'run_completed' | 'run_failed'
  title: string
  body: string
}

export interface CubeplexDesktopBridge {
  profiles: {
    list(): Promise<{ profiles: ServerProfile[]; activeProfileId: string }>
    add(url: string, label?: string): Promise<ServerProfile>
    switchActive(profileId: string): Promise<void>
    remove(profileId: string): Promise<void>
  }
  auth: {
    getState(): Promise<AuthState>
    startLogin(profileId: string): Promise<void>
    getAccessToken(profileId?: string): Promise<string | null>
    refreshAccessToken(profileId?: string): Promise<boolean>
    logout(profileId?: string): Promise<void>
    onAuthChanged(cb: (state: AuthState) => void): () => void
  }
  bridge: {
    getState(): Promise<BridgeStateSnapshot>
    addRootDialog(): Promise<AuthorizedRoot | null>
    removeRoot(rootId: string): Promise<void>
    setApprovalMode(mode: DesktopApprovalMode): Promise<void>
    triggerKillSwitch(): Promise<void>
    resumeKillSwitch(): Promise<void>
    disconnectBrowserTab(tabId: string): Promise<void>
    disconnectAllBrowserTabs(): Promise<void>
    setGuiEnabled(enabled: boolean): Promise<void>
    refreshGuiStatus(): Promise<GuiBridgeState>
    openPrivacySettings(pane: 'accessibility' | 'screen'): Promise<void>
    onStateChanged(cb: (snapshot: BridgeStateSnapshot) => void): () => void
    onLocalApprovalRequest(cb: (req: LocalApprovalRequest) => void): () => void
    onLocalApprovalResolved(cb: (requestId: string) => void): () => void
    getPendingLocalApprovals(): Promise<LocalApprovalRequest[]>
    respondLocalApproval(requestId: string, decision: LocalApprovalDecision): Promise<void>
  }
  preview?: {
    registerHtml(html: string): Promise<string>
    registerPdf?(bytes: Uint8Array): Promise<string>
  }
  settings: {
    get(): Promise<DesktopSettings>
    update(patch: Partial<DesktopSettings>): Promise<DesktopSettings>
  }
  shell: {
    openExternal(url: string): Promise<void>
    revealInFileManager(targetPath: string): Promise<void>
    openInTerminal?(targetPath: string): Promise<void>
  }
  notifications?: {
    notify(payload: DesktopNotificationRequest): Promise<void>
  }
  updater?: {
    getState(): Promise<DesktopUpdateState>
    checkForUpdates(): Promise<DesktopUpdateState>
    downloadUpdate(): Promise<DesktopUpdateState>
    quitAndInstall(opts: {
      hasActiveRuns: boolean
    }): Promise<{ installed: boolean; deferred: boolean }>
    notifyActiveRunsIdle?(): Promise<void>
    onStateChanged(cb: (state: DesktopUpdateState) => void): () => void
  }
  killBar?: {
    show(actionText: string): Promise<void>
    hide(): Promise<void>
  }
  shortcuts?: {
    getStatus(): Promise<ShortcutRegistrationResult>
    update(patch: Partial<DesktopShortcuts>): Promise<ShortcutRegistrationResult>
    reset(): Promise<ShortcutRegistrationResult>
  }
  powerBlocker?: {
    setActiveRun(active: boolean): Promise<void>
  }
  app?: {
    onNewChat(cb: () => void): () => void
    onOpenSettings(cb: () => void): () => void
  }
  platform: DesktopPlatform
  appVersion: string
}
