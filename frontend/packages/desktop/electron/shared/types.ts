export type DesktopPlatform = 'macos' | 'windows'
export type DesktopTheme = 'light' | 'dark' | 'system'
export type DesktopLocale = 'en' | 'zh'
export type DesktopLocalePreference = 'system' | DesktopLocale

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
  localePreference?: DesktopLocalePreference
  onboardingCompleted: boolean
  openAtLogin?: boolean
  shortcuts?: DesktopShortcuts
  guiControlEnabled?: boolean
  defaultExecutionTarget?: 'cloud_sandbox' | 'desktop_device'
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

export interface BrowserPairingRequestDto {
  requestId: string
  code: string
  origin: string
  expiresAt: string
}

export interface BrowserBridgeState {
  connected: boolean
  relayPort: number | null
  pairingToken: string
  pairingUri?: string | null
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

export interface LocalAllowRuleSuggestion {
  kind: 'shell_prefix' | 'fs_path' | 'browser_domain'
  pattern: string
  label?: string
}

export interface PolicyAllowRuleDto {
  id: string
  kind: 'shell_prefix' | 'fs_path' | 'browser_domain'
  pattern: string
  label?: string
  createdAt: string
}

export interface FileCheckpointDto {
  id: string
  path: string
  existedBefore: boolean
  backupPath: string | null
  createdAt: string
  operation: 'write_bytes' | 'delete'
  conversationId?: string
  sizeBytes?: number
}

export interface QuickEntrySubmitEvent {
  prompt: string
  attachScreenContext: boolean
  screenThumbnailDataUrl?: string | null
}

export interface LocalFileEntryDto {
  name: string
  path: string
  isDirectory: boolean
  sizeBytes: number
  updatedAt: string
}

export interface LocalFileSearchResultDto {
  path: string
  relativePath: string
  rootLabel: string
  name: string
}

export interface LocalFilePreviewDto {
  path: string
  name: string
  content: string
  truncated: boolean
  sizeBytes: number
  encoding: 'utf-8'
}

export interface LocalApprovalRequest {
  requestId: string
  riskLevel: 'L1' | 'L2'
  namespace: 'fs' | 'shell' | 'gui'
  method: string
  target: string
  summary: string
  allowTrustL1: boolean
  allowRuleSuggestion?: LocalAllowRuleSuggestion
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
    revealExtensionFolder?(): Promise<{ ok: boolean; path: string | null }>
    openBrowserExtensionsPage?(
      browser?: 'chrome' | 'edge' | 'arc',
    ): Promise<{ ok: boolean; browser: string; url: string }>
    getPendingBrowserPairings?(): Promise<BrowserPairingRequestDto[]>
    respondBrowserPairing?(requestId: string, approved: boolean): Promise<boolean>
    onBrowserPairingRequest?(cb: (req: BrowserPairingRequestDto) => void): () => void
    onBrowserPairingResolved?(cb: (requestId: string) => void): () => void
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
    onQuickEntrySubmit?(cb: (payload: QuickEntrySubmitEvent) => void): () => void
    markRendererReady?(): Promise<void>
  }
  quickEntry?: {
    submit(payload: {
      prompt: string
      attachScreenContext: boolean
    }): Promise<{ ok: boolean; attachedScreen: boolean }>
    dismiss(): Promise<void>
    resize(height: number): Promise<number>
    openMainWindow(): Promise<void>
    captureScreen(): Promise<string | null>
    onShown?(cb: () => void): () => void
  }
  localFiles?: {
    listDir(dirPath: string): Promise<LocalFileEntryDto[]>
    search(query: string, limit?: number): Promise<LocalFileSearchResultDto[]>
    readPreview(filePath: string, maxBytes?: number): Promise<LocalFilePreviewDto>
  }
  policy?: {
    listAllowRules(): Promise<PolicyAllowRuleDto[]>
    addAllowRule(rule: LocalAllowRuleSuggestion): Promise<PolicyAllowRuleDto>
    removeAllowRule(ruleId: string): Promise<void>
  }
  checkpoints?: {
    list(filter?: { path?: string; conversationId?: string }): Promise<FileCheckpointDto[]>
    restore(
      checkpointId: string,
    ): Promise<{ restored: boolean; checkpointId: string; path: string }>
    revertFile(filePath: string): Promise<{ restored: boolean; checkpointId: string; path: string }>
  }
  platform: DesktopPlatform
  appVersion: string
}
