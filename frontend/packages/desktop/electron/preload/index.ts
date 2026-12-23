import { contextBridge, ipcRenderer } from 'electron'
import type {
  AuthState,
  BridgeStateSnapshot,
  BrowserPairingRequestDto,
  CubeplexDesktopBridge,
  DesktopApprovalMode,
  DesktopNotificationRequest,
  DesktopSettings,
  DesktopShortcuts,
  DesktopUpdateState,
  LocalApprovalDecision,
  LocalApprovalRequest,
  QuickEntrySubmitEvent,
} from '../shared/types'

const bridge: CubeplexDesktopBridge = {
  profiles: {
    list: () => ipcRenderer.invoke('cubeplex:profiles:list'),
    add: (url: string, label?: string) => ipcRenderer.invoke('cubeplex:profiles:add', url, label),
    switchActive: (profileId: string) => ipcRenderer.invoke('cubeplex:profiles:switch', profileId),
    remove: (profileId: string) => ipcRenderer.invoke('cubeplex:profiles:remove', profileId),
  },
  auth: {
    getState: () => ipcRenderer.invoke('cubeplex:auth:get-state'),
    startLogin: (profileId: string) => ipcRenderer.invoke('cubeplex:auth:start-login', profileId),
    getAccessToken: (profileId?: string) =>
      ipcRenderer.invoke('cubeplex:auth:get-access-token', profileId),
    refreshAccessToken: (profileId?: string) =>
      ipcRenderer.invoke('cubeplex:auth:refresh', profileId),
    logout: (profileId?: string) => ipcRenderer.invoke('cubeplex:auth:logout', profileId),
    onAuthChanged: (cb: (state: AuthState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: AuthState) => cb(state)
      ipcRenderer.on('cubeplex:auth-changed', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:auth-changed', listener)
      }
    },
  },
  bridge: {
    getState: () => ipcRenderer.invoke('cubeplex:bridge:get-state'),
    addRootDialog: () => ipcRenderer.invoke('cubeplex:bridge:add-root-dialog'),
    removeRoot: (rootId: string) => ipcRenderer.invoke('cubeplex:bridge:remove-root', rootId),
    setApprovalMode: (mode: DesktopApprovalMode) =>
      ipcRenderer.invoke('cubeplex:bridge:set-approval-mode', mode),
    triggerKillSwitch: () => ipcRenderer.invoke('cubeplex:bridge:kill-switch'),
    resumeKillSwitch: () => ipcRenderer.invoke('cubeplex:bridge:resume-kill-switch'),
    disconnectBrowserTab: (tabId: string) =>
      ipcRenderer.invoke('cubeplex:bridge:browser-disconnect-tab', tabId),
    disconnectAllBrowserTabs: () => ipcRenderer.invoke('cubeplex:bridge:browser-disconnect-all'),
    revealExtensionFolder: () => ipcRenderer.invoke('cubeplex:bridge:browser-reveal-extension'),
    openBrowserExtensionsPage: (browser?: 'chrome' | 'edge' | 'arc') =>
      ipcRenderer.invoke('cubeplex:bridge:browser-open-extensions-page', browser),
    getPendingBrowserPairings: () =>
      ipcRenderer.invoke('cubeplex:bridge:browser-get-pending-pairings'),
    respondBrowserPairing: (requestId: string, approved: boolean) =>
      ipcRenderer.invoke('cubeplex:bridge:browser-respond-pairing', requestId, approved),
    onBrowserPairingRequest: (cb: (req: BrowserPairingRequestDto) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, req: BrowserPairingRequestDto) => cb(req)
      ipcRenderer.on('cubeplex:bridge:browser-pair-request', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:bridge:browser-pair-request', listener)
      }
    },
    onBrowserPairingResolved: (cb: (requestId: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, requestId: string) => cb(requestId)
      ipcRenderer.on('cubeplex:bridge:browser-pair-resolved', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:bridge:browser-pair-resolved', listener)
      }
    },
    setGuiEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('cubeplex:bridge:set-gui-enabled', enabled),
    refreshGuiStatus: () => ipcRenderer.invoke('cubeplex:bridge:refresh-gui-status'),
    openPrivacySettings: (pane: 'accessibility' | 'screen') =>
      ipcRenderer.invoke('cubeplex:bridge:open-privacy-settings', pane),
    onStateChanged: (cb: (snapshot: BridgeStateSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snap: BridgeStateSnapshot) => cb(snap)
      ipcRenderer.on('cubeplex:bridge-changed', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:bridge-changed', listener)
      }
    },
    onLocalApprovalRequest: (cb: (req: LocalApprovalRequest) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, req: LocalApprovalRequest) => cb(req)
      ipcRenderer.on('cubeplex:bridge:approval-request', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:bridge:approval-request', listener)
      }
    },
    onLocalApprovalResolved: (cb: (requestId: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, requestId: string) => cb(requestId)
      ipcRenderer.on('cubeplex:bridge:approval-resolved', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:bridge:approval-resolved', listener)
      }
    },
    getPendingLocalApprovals: () => ipcRenderer.invoke('cubeplex:bridge:get-pending-approvals'),
    respondLocalApproval: (requestId: string, decision: LocalApprovalDecision) =>
      ipcRenderer.invoke('cubeplex:bridge:approval-respond', requestId, decision),
  },
  preview: {
    registerHtml: (html: string) => ipcRenderer.invoke('cubeplex:preview:register-html', html),
    registerPdf: (bytes: Uint8Array) => ipcRenderer.invoke('cubeplex:preview:register-pdf', bytes),
  },
  settings: {
    get: () => ipcRenderer.invoke('cubeplex:settings:get'),
    update: (patch: Partial<DesktopSettings>) =>
      ipcRenderer.invoke('cubeplex:settings:update', patch),
  },
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke('cubeplex:shell:open-external', url),
    revealInFileManager: (targetPath: string) =>
      ipcRenderer.invoke('cubeplex:shell:reveal-in-file-manager', targetPath),
    openInTerminal: (targetPath: string) =>
      ipcRenderer.invoke('cubeplex:shell:open-in-terminal', targetPath),
  },
  notifications: {
    notify: (payload: DesktopNotificationRequest) =>
      ipcRenderer.invoke('cubeplex:notifications:notify', payload),
  },
  updater: {
    getState: () => ipcRenderer.invoke('cubeplex:updater:get-state'),
    checkForUpdates: () => ipcRenderer.invoke('cubeplex:updater:check'),
    downloadUpdate: () => ipcRenderer.invoke('cubeplex:updater:download'),
    quitAndInstall: (opts: { hasActiveRuns: boolean }) =>
      ipcRenderer.invoke('cubeplex:updater:quit-and-install', opts),
    notifyActiveRunsIdle: () => ipcRenderer.invoke('cubeplex:updater:notify-idle'),
    onStateChanged: (cb: (state: DesktopUpdateState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState) => cb(state)
      ipcRenderer.on('cubeplex:updater-changed', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:updater-changed', listener)
      }
    },
  },
  killBar: {
    show: (actionText: string) => ipcRenderer.invoke('cubeplex:killbar:show', actionText),
    hide: () => ipcRenderer.invoke('cubeplex:killbar:hide'),
  },
  shortcuts: {
    getStatus: () => ipcRenderer.invoke('cubeplex:shortcuts:get-status'),
    update: (patch: Partial<DesktopShortcuts>) =>
      ipcRenderer.invoke('cubeplex:shortcuts:update', patch),
    reset: () => ipcRenderer.invoke('cubeplex:shortcuts:reset'),
  },
  powerBlocker: {
    setActiveRun: (active: boolean) => ipcRenderer.invoke('cubeplex:power:set-active-run', active),
  },
  app: {
    onNewChat: (cb: () => void) => {
      const listener = () => cb()
      ipcRenderer.on('cubeplex:app:new-chat', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:app:new-chat', listener)
      }
    },
    onOpenSettings: (cb: () => void) => {
      const listener = () => cb()
      ipcRenderer.on('cubeplex:app:open-settings', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:app:open-settings', listener)
      }
    },
    onQuickEntrySubmit: (cb: (payload: QuickEntrySubmitEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: QuickEntrySubmitEvent) =>
        cb(payload)
      ipcRenderer.on('cubeplex:app:quick-entry-submit', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:app:quick-entry-submit', listener)
      }
    },
    markRendererReady: () => ipcRenderer.invoke('cubeplex:app:renderer-ready'),
  },
  quickEntry: {
    submit: (payload) => ipcRenderer.invoke('cubeplex:quick-entry:submit', payload),
    dismiss: () => ipcRenderer.invoke('cubeplex:quick-entry:dismiss'),
    resize: (height: number) => ipcRenderer.invoke('cubeplex:quick-entry:resize', height),
    openMainWindow: () => ipcRenderer.invoke('cubeplex:quick-entry:open-main'),
    captureScreen: () => ipcRenderer.invoke('cubeplex:quick-entry:capture-screen'),
    onShown: (cb: () => void) => {
      const listener = () => cb()
      ipcRenderer.on('cubeplex:quick-entry:shown', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:quick-entry:shown', listener)
      }
    },
  },
  localFiles: {
    listDir: (dirPath: string) => ipcRenderer.invoke('cubeplex:files:list-dir', dirPath),
    search: (query: string, limit?: number) =>
      ipcRenderer.invoke('cubeplex:files:search', query, limit),
    readPreview: (filePath: string, maxBytes?: number) =>
      ipcRenderer.invoke('cubeplex:files:read-preview', filePath, maxBytes),
  },
  policy: {
    listAllowRules: () => ipcRenderer.invoke('cubeplex:bridge:list-allow-rules'),
    addAllowRule: (rule) => ipcRenderer.invoke('cubeplex:bridge:add-allow-rule', rule),
    removeAllowRule: (ruleId: string) =>
      ipcRenderer.invoke('cubeplex:bridge:remove-allow-rule', ruleId),
  },
  checkpoints: {
    list: (filter) => ipcRenderer.invoke('cubeplex:bridge:list-checkpoints', filter),
    restore: (checkpointId: string) =>
      ipcRenderer.invoke('cubeplex:bridge:restore-checkpoint', checkpointId),
    revertFile: (filePath: string) => ipcRenderer.invoke('cubeplex:bridge:revert-file', filePath),
  },
  platform: process.platform === 'win32' ? 'windows' : 'macos',
  appVersion: (ipcRenderer.sendSync('cubeplex:app:get-version') as string | undefined) || '0.11.0',
}

contextBridge.exposeInMainWorld('cubeplexDesktop', bridge)
