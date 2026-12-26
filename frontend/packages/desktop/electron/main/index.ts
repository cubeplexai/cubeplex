import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  protocol,
  safeStorage,
  session,
  shell,
  systemPreferences,
} from 'electron'
import { DesktopAuthManager, type TokenCipher } from './auth'
import { buildContentSecurityPolicy } from './csp'
import { FloatingKillBarController } from './floatingKillBar'
import { LocalApprovalManager } from './localApprovalManager'
import { DesktopNotificationService } from './notifications'
import { registerPolicyAndCheckpointIpc } from './policyCheckpointIpc'
import { PowerBlockerManager } from './powerBlocker'
import { ProfileStore } from './profiles'
import { QuickEntryWindowController, registerQuickEntryAndFilesIpc } from './quickEntryWindow'
import {
  applyLoginItemSettings,
  GlobalShortcutManager,
  installApplicationMenu,
  sanitizeShortcutsPatch,
} from './shortcutManager'
import { TrayManager } from './trayManager'
import { DesktopUpdateManager } from './updater'
import { WindowStateStore } from './windowState'
import { BrowserAdapter } from '../bridge/browserAdapter'
import { CheckpointManager } from '../bridge/checkpointManager'
import { openBrowserExtensionsPage, syncBundledExtensionDir } from '../bridge/extensionBundle'
import { FsRunner } from '../bridge/fsRunner'
import { GuiAutomationAdapter } from '../bridge/guiAdapter'
import { LocalFileIndex } from '../bridge/localFileIndex'
import { PolicyEngine, resolveCanonicalPath } from '../bridge/policyEngine'
import { ShellRunner } from '../bridge/shellRunner'
import { SkillCacheManager } from '../bridge/skillCacheManager'
import { BridgeWsClient } from '../bridge/wsClient'
import { resolveSystemLocale } from '../shared/locale'
import {
  DEFAULT_DESKTOP_SHORTCUTS,
  type AuthState,
  type BridgeStateSnapshot,
  type DesktopApprovalMode,
  type DesktopLocale,
  type DesktopLocalePreference,
  type DesktopPlatform,
  type DesktopSettings,
  type DesktopShortcuts,
  type LocalAllowRuleSuggestion,
  type LocalApprovalDecision,
} from '../shared/types'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cubeplex-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
    },
  },
])

const DEFAULT_SETTINGS: DesktopSettings = {
  hideToTrayOnClose: false,
  theme: 'system',
  locale: 'en',
  localePreference: 'system',
  onboardingCompleted: false,
  openAtLogin: false,
  shortcuts: { ...DEFAULT_DESKTOP_SHORTCUTS },
  guiControlEnabled: false,
  defaultExecutionTarget: 'cloud_sandbox',
}

function detectSystemLocale(): DesktopLocale {
  try {
    const preferred =
      typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : []
    if (preferred.length > 0) {
      return resolveSystemLocale(preferred)
    }
    const single = typeof app.getLocale === 'function' ? app.getLocale() : ''
    return resolveSystemLocale(single ? [single] : [])
  } catch {
    return 'en'
  }
}

function createSafeStorageCipher(): TokenCipher {
  return {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt(plaintext: string): string {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('OS credential encryption is unavailable')
      }
      return `enc:${safeStorage.encryptString(plaintext).toString('base64')}`
    },
    decrypt(ciphertext: string): string {
      if (!ciphertext.startsWith('enc:') || !safeStorage.isEncryptionAvailable()) {
        throw new Error('Encrypted credential cannot be decrypted')
      }
      return safeStorage.decryptString(Buffer.from(ciphertext.slice(4), 'base64'))
    },
  }
}

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

const VALID_THEMES = new Set<DesktopSettings['theme']>(['light', 'dark', 'system'])
const VALID_LOCALES = new Set<DesktopSettings['locale']>(['en', 'zh'])
const VALID_LOCALE_PREFS = new Set<DesktopLocalePreference>(['system', 'en', 'zh'])
const VALID_EXECUTION_TARGETS = new Set<NonNullable<DesktopSettings['defaultExecutionTarget']>>([
  'cloud_sandbox',
  'desktop_device',
])

function sanitizeSettingsPatch(current: DesktopSettings, patch: unknown): DesktopSettings {
  if (!patch || typeof patch !== 'object') return current
  const raw = patch as Record<string, unknown>
  const currentShortcuts = current.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS
  let nextPreference: DesktopLocalePreference = current.localePreference ?? 'system'
  let nextLocale: DesktopLocale = current.locale

  if (
    typeof raw.localePreference === 'string' &&
    VALID_LOCALE_PREFS.has(raw.localePreference as DesktopLocalePreference)
  ) {
    nextPreference = raw.localePreference as DesktopLocalePreference
    nextLocale = nextPreference === 'system' ? detectSystemLocale() : nextPreference
  } else if (
    typeof raw.locale === 'string' &&
    VALID_LOCALES.has(raw.locale as DesktopSettings['locale'])
  ) {
    nextPreference = raw.locale as DesktopLocale
    nextLocale = raw.locale as DesktopLocale
  } else if (nextPreference === 'system') {
    nextLocale = detectSystemLocale()
  }

  return {
    hideToTrayOnClose:
      typeof raw.hideToTrayOnClose === 'boolean'
        ? raw.hideToTrayOnClose
        : current.hideToTrayOnClose,
    theme:
      typeof raw.theme === 'string' && VALID_THEMES.has(raw.theme as DesktopSettings['theme'])
        ? (raw.theme as DesktopSettings['theme'])
        : current.theme,
    locale: nextLocale,
    localePreference: nextPreference,
    onboardingCompleted:
      typeof raw.onboardingCompleted === 'boolean'
        ? raw.onboardingCompleted
        : current.onboardingCompleted,
    openAtLogin:
      typeof raw.openAtLogin === 'boolean'
        ? raw.openAtLogin
        : (current.openAtLogin ?? DEFAULT_SETTINGS.openAtLogin),
    shortcuts:
      raw.shortcuts && typeof raw.shortcuts === 'object'
        ? sanitizeShortcutsPatch(currentShortcuts, raw.shortcuts)
        : { ...currentShortcuts },
    guiControlEnabled:
      typeof raw.guiControlEnabled === 'boolean'
        ? raw.guiControlEnabled
        : (current.guiControlEnabled ?? DEFAULT_SETTINGS.guiControlEnabled),
    defaultExecutionTarget:
      typeof raw.defaultExecutionTarget === 'string' &&
      VALID_EXECUTION_TARGETS.has(
        raw.defaultExecutionTarget as NonNullable<DesktopSettings['defaultExecutionTarget']>,
      )
        ? (raw.defaultExecutionTarget as NonNullable<DesktopSettings['defaultExecutionTarget']>)
        : (current.defaultExecutionTarget ?? DEFAULT_SETTINGS.defaultExecutionTarget),
  }
}

function validateSafeLocalPath(targetPath: string, allowedDirs: string[]): string {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    throw new Error('Invalid file path')
  }
  if (/^[\\/]{2}/.test(targetPath)) {
    throw new Error('Network paths are not allowed')
  }
  if (!path.isAbsolute(targetPath)) {
    throw new Error('Path must be absolute')
  }
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p)
  const resolvedTarget = resolveCanonicalPath(targetPath)
  const isAllowed = allowedDirs.some((dir) => {
    try {
      const resolvedDir = resolveCanonicalPath(dir)
      const rel = path.relative(norm(resolvedDir), norm(resolvedTarget))
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
    } catch {
      return false
    }
  })
  if (!isAllowed) {
    throw new Error('Path is outside allowed directories')
  }
  // If the file was deleted, walk up to the nearest existing ancestor within allowedDirs.
  let existing = resolvedTarget
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  return existing
}

let mainWindow: BrowserWindow | null = null
let rendererReady = false
const pendingWindowEvents: Array<{ channel: string; payload: unknown }> = []
let isQuitting = false
let pendingDeepLinkUrl: string | null = null
let deepLinkHandler: ((url: string) => void) | null = null

function sendToWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function sendOrQueueToWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed() && rendererReady) {
    mainWindow.webContents.send(channel, payload)
    return
  }
  pendingWindowEvents.push({ channel, payload })
  if (pendingWindowEvents.length > 20) {
    pendingWindowEvents.shift()
  }
}

function flushPendingWindowEvents(): void {
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) return
  while (pendingWindowEvents.length > 0) {
    const next = pendingWindowEvents.shift()
    if (next) {
      mainWindow.webContents.send(next.channel, next.payload)
    }
  }
}

function resolvePlatform(): DesktopPlatform {
  return process.platform === 'win32' ? 'windows' : 'macos'
}

function loadSettings(dataDir: string): DesktopSettings {
  const systemLocale = detectSystemLocale()
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<DesktopSettings>
    const pref: DesktopLocalePreference =
      typeof parsed.localePreference === 'string' &&
      VALID_LOCALE_PREFS.has(parsed.localePreference as DesktopLocalePreference)
        ? (parsed.localePreference as DesktopLocalePreference)
        : 'system'
    const resolvedLocale: DesktopLocale =
      pref === 'system'
        ? systemLocale
        : VALID_LOCALES.has(pref)
          ? pref
          : (parsed.locale ?? systemLocale)
    return {
      hideToTrayOnClose: parsed.hideToTrayOnClose ?? DEFAULT_SETTINGS.hideToTrayOnClose,
      theme: parsed.theme ?? DEFAULT_SETTINGS.theme,
      locale: resolvedLocale,
      localePreference: pref,
      onboardingCompleted: parsed.onboardingCompleted ?? DEFAULT_SETTINGS.onboardingCompleted,
      openAtLogin: parsed.openAtLogin ?? DEFAULT_SETTINGS.openAtLogin,
      shortcuts: sanitizeShortcutsPatch(DEFAULT_DESKTOP_SHORTCUTS, parsed.shortcuts),
      guiControlEnabled:
        typeof parsed.guiControlEnabled === 'boolean'
          ? parsed.guiControlEnabled
          : DEFAULT_SETTINGS.guiControlEnabled,
      defaultExecutionTarget:
        typeof parsed.defaultExecutionTarget === 'string' &&
        VALID_EXECUTION_TARGETS.has(
          parsed.defaultExecutionTarget as NonNullable<DesktopSettings['defaultExecutionTarget']>,
        )
          ? (parsed.defaultExecutionTarget as NonNullable<
              DesktopSettings['defaultExecutionTarget']
            >)
          : DEFAULT_SETTINGS.defaultExecutionTarget,
    }
  } catch {
    return {
      ...DEFAULT_SETTINGS,
      locale: systemLocale,
      localePreference: 'system',
      shortcuts: { ...DEFAULT_DESKTOP_SHORTCUTS },
    }
  }
}

function saveSettings(dataDir: string, settings: DesktopSettings): void {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2), {
    mode: 0o600,
  })
}

async function bootstrap(): Promise<void> {
  await app.whenReady()
  app.setAsDefaultProtocolClient('cubeplex')

  const previewCsp = [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://esm.sh",
    "style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://esm.sh",
    'img-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')

  const previewHtmlStore = new Map<string, string>()
  const previewPdfStore = new Map<string, Uint8Array>()
  protocol.handle('cubeplex-preview', (request) => {
    let host = ''
    let id = ''
    try {
      const parsed = new URL(request.url)
      host = parsed.hostname
      id = parsed.pathname.replace(/^\/+/, '')
    } catch {
      return new Response('Invalid preview URL', { status: 400 })
    }
    if (host === 'pdf') {
      const pdfBytes = previewPdfStore.get(id)
      if (!pdfBytes) {
        return new Response('Preview expired', { status: 404 })
      }
      return new Response(Buffer.from(pdfBytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Security-Policy': "default-src 'none'; connect-src 'none'",
        },
      })
    }
    const html = previewHtmlStore.get(id)
    if (html === undefined) {
      return new Response('Preview expired', { status: 404 })
    }
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': previewCsp,
      },
    })
  })
  ipcMain.handle('cubeplex:preview:register-html', (_ev, html: string) => {
    const id = crypto.randomUUID()
    previewHtmlStore.set(id, typeof html === 'string' ? html : '')
    if (previewHtmlStore.size > 100) {
      const oldest = previewHtmlStore.keys().next().value
      if (oldest) previewHtmlStore.delete(oldest)
    }
    return `cubeplex-preview://html/${id}`
  })
  ipcMain.handle('cubeplex:preview:register-pdf', (_ev, bytes: Uint8Array | ArrayBuffer) => {
    const id = crypto.randomUUID()
    const buf =
      bytes instanceof Uint8Array
        ? bytes
        : bytes instanceof ArrayBuffer
          ? new Uint8Array(bytes)
          : new Uint8Array(0)
    previewPdfStore.set(id, buf)
    if (previewPdfStore.size > 30) {
      const oldest = previewPdfStore.keys().next().value
      if (oldest) previewPdfStore.delete(oldest)
    }
    return `cubeplex-preview://pdf/${id}`
  })

  ipcMain.on('cubeplex:app:get-version', (event) => {
    event.returnValue = app.getVersion()
  })

  const dataDir = path.join(app.getPath('userData'), 'cubeplex-desktop')
  const skillsCacheRoot = path.join(dataDir, 'skills-cache')
  let settings = loadSettings(dataDir)
  const windowStateStore = new WindowStateStore({ dataDir })
  const powerBlocker = new PowerBlockerManager()
  let trayManager: TrayManager | null = null
  let stopTrackingWindowState: (() => void) | null = null
  const profiles = new ProfileStore(dataDir)
  const policy = new PolicyEngine({ dataDir })
  const skillCacheManager = new SkillCacheManager(skillsCacheRoot, policy, {
    getProfileId: () => profiles.getActive().id,
  })

  let emitBridgeState = () => {}
  const approvalManager = new LocalApprovalManager({
    onRequest: (payload) => {
      sendToWindow('cubeplex:bridge:approval-request', payload)
      trayManager?.update({ pendingApprovalCount: approvalManager.listPending().length })
    },
    onResolved: (requestId) => {
      sendToWindow('cubeplex:bridge:approval-resolved', requestId)
      trayManager?.update({ pendingApprovalCount: approvalManager.listPending().length })
    },
  })

  const resolveAllPendingApprovalsAsDeny = () => {
    approvalManager.cancelAll()
  }

  ipcMain.handle('cubeplex:bridge:get-pending-approvals', () => approvalManager.listPending())

  ipcMain.handle(
    'cubeplex:bridge:approval-respond',
    (_ev, requestId: string, decision: LocalApprovalDecision) => {
      approvalManager.respond(requestId, decision)
    },
  )

  const requestLocalApproval = async (req: {
    riskLevel: 'L1' | 'L2'
    namespace: 'fs' | 'shell' | 'gui'
    method: string
    target: string
    summary: string
    allowRuleSuggestion?: LocalAllowRuleSuggestion
    isStale?: () => boolean
  }): Promise<boolean> => {
    const allowTrustL1 = req.riskLevel === 'L1' && policy.getApprovalMode() === 'ask'
    let decision: LocalApprovalDecision = 'deny'

    if (mainWindow && !mainWindow.isDestroyed()) {
      const pendingPromise = approvalManager.request({
        riskLevel: req.riskLevel,
        namespace: req.namespace,
        method: req.method,
        target: req.target,
        summary: req.summary,
        allowTrustL1,
        allowRuleSuggestion: req.allowRuleSuggestion,
        isStale: req.isStale,
      })
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isFocused()) {
          mainWindow.show()
        } else {
          notificationService.notifyLocalApproval(req.summary, req.target)
        }
      }
      decision = await pendingPromise
    } else {
      const res = await dialog.showMessageBox({
        type: 'question',
        buttons: allowTrustL1
          ? ['Deny', 'Approve Once', 'Trust Session (L1)']
          : ['Deny', 'Approve Once'],
        defaultId: 0,
        cancelId: 0,
        title: `CubePlex Local Action (${req.riskLevel})`,
        message: `Allow CubePlex agent to run ${req.namespace}.${req.method}?`,
        detail: req.summary,
      })
      decision =
        allowTrustL1 && res.response === 2
          ? 'trust_session'
          : res.response === 1
            ? 'approve_once'
            : 'deny'
    }

    if (req.isStale?.() || policy.isKillSwitchActive()) {
      return false
    }
    if (allowTrustL1 && decision === 'trust_session') {
      policy.setApprovalMode('trust_session')
      emitBridgeState()
      return true
    }
    return decision === 'approve_once'
  }

  const checkpointManager = new CheckpointManager(policy, { dataDir })
  const localFileIndex = new LocalFileIndex(policy)
  const fsRunner = new FsRunner(policy, {
    onChangedFilesUpdated: () => emitBridgeState(),
    requestApproval: requestLocalApproval,
    checkpointManager,
  })
  const shellRunner = new ShellRunner(policy, {
    requestApproval: requestLocalApproval,
  })
  let bridgeClient: BridgeWsClient | null = null

  const relayCipher = createSafeStorageCipher()
  const bundledExtensionDir = syncBundledExtensionDir(dataDir)
  const browserAdapter = new BrowserAdapter(policy, {
    dataDir,
    cipher: relayCipher.isAvailable?.() ? relayCipher : undefined,
    onStateChanged: () => {
      bridgeClient?.sendCapabilitiesUpdate()
      emitBridgeState()
    },
    onPairingRequest: (req) => {
      showOrCreateWindow()
      sendOrQueueToWindow('cubeplex:bridge:browser-pair-request', req)
    },
    onPairingResolved: (requestId) => {
      sendToWindow('cubeplex:bridge:browser-pair-resolved', requestId)
    },
  })
  void browserAdapter.startRelay().catch((err: unknown) => {
    console.error('[cubeplex-desktop] Browser relay failed to start:', err)
  })

  const checkMacPermissions = () => {
    if (process.platform !== 'darwin') {
      return {
        accessibility: 'granted' as const,
        screenRecording: 'granted' as const,
      }
    }
    const accessibility = systemPreferences.isTrustedAccessibilityClient(false)
      ? ('granted' as const)
      : ('denied' as const)
    const screenStatus = systemPreferences.getMediaAccessStatus('screen')
    const screenRecording =
      screenStatus === 'granted'
        ? ('granted' as const)
        : screenStatus === 'denied' || screenStatus === 'restricted'
          ? ('denied' as const)
          : ('unknown' as const)
    return { accessibility, screenRecording }
  }

  const guiAdapter = new GuiAutomationAdapter(policy, {
    enabled: Boolean(settings.guiControlEnabled),
    checkPermissions: checkMacPermissions,
    requestApproval: requestLocalApproval,
    onStateChanged: () => {
      bridgeClient?.sendCapabilitiesUpdate()
      emitBridgeState()
    },
  })

  const auth = new DesktopAuthManager({
    dataDir,
    appVersion: app.getVersion(),
    platform: resolvePlatform(),
    cipher: createSafeStorageCipher(),
    getProfile: (id) => profiles.getById(id),
    getActiveProfileId: () => profiles.list().activeProfileId,
    openExternalUrl: async (url) => {
      if (!isAllowedExternalUrl(url)) throw new Error('Blocked unsafe external URL')
      await shell.openExternal(url)
    },
  })

  const buildBridgeSnapshot = (): BridgeStateSnapshot => ({
    status: bridgeClient?.getStatus() ?? 'disconnected',
    killSwitchActive: policy.isKillSwitchActive(),
    approvalMode: policy.getApprovalMode(),
    roots: policy.listRoots(),
    changedFiles: fsRunner.getChangedFiles(),
    browser: browserAdapter.getSnapshot(),
    gui: guiAdapter.getSnapshot(),
  })

  emitBridgeState = () => {
    const snap = buildBridgeSnapshot()
    sendToWindow('cubeplex:bridge-changed', snap)
    trayManager?.update({
      bridgeStatus: snap.status,
      killSwitchActive: snap.killSwitchActive,
    })
  }

  bridgeClient = new BridgeWsClient({
    appVersion: app.getVersion(),
    platform: resolvePlatform(),
    policy,
    fsRunner,
    shellRunner,
    browserAdapter,
    guiAdapter,
    skillCacheManager,
    getConnectionInfo: async () => {
      const activeProfile = profiles.getActive()
      const state = auth.getState(activeProfile.id)
      if (!state.authenticated || !state.deviceId) return null
      const accessToken = await auth.getAccessToken(activeProfile.id)
      if (!accessToken) return null
      return { baseUrl: activeProfile.baseUrl, deviceId: state.deviceId, accessToken }
    },
    refreshAccessToken: () => auth.refreshAccessToken(profiles.getActive().id),
    onStatusChanged: () => emitBridgeState(),
    onCancel: (all) => {
      if (all) approvalManager.cancelAll()
      else approvalManager.cancelStale()
    },
    onRpcActivityChanged: ({ inFlightCount, activeAction }) => {
      powerBlocker.setRpcInFlightCount(inFlightCount)
      trayManager?.update({
        inFlightRpcCount: inFlightCount,
        activeAction: inFlightCount > 0 ? activeAction : null,
      })
      if (inFlightCount > 0 && activeAction) {
        floatingKillBar.show(activeAction, settings.locale)
      } else {
        floatingKillBar.hide()
      }
    },
  })

  let activeBridgeKey: string | null = null
  const syncBridgeWithAuth = (state: AuthState) => {
    if (state.authenticated && state.deviceId) {
      const nextKey = `${state.profileId}:${state.deviceId}`
      if (nextKey !== activeBridgeKey) {
        activeBridgeKey = nextKey
        bridgeClient.stop()
        bridgeClient.start()
      } else if (bridgeClient.getStatus() === 'disconnected') {
        bridgeClient.start()
      }
    } else {
      activeBridgeKey = null
      bridgeClient.stop()
    }
  }

  auth.onAuthChanged((state: AuthState) => {
    sendToWindow('cubeplex:auth-changed', state)
    syncBridgeWithAuth(state)
  })
  syncBridgeWithAuth(auth.getState())

  const triggerEmergencyStop = () => {
    floatingKillBar.hide()
    bridgeClient.triggerEmergencyStop()
    emitBridgeState()
  }

  const resumeFromKillSwitch = () => {
    policy.resetKillSwitch()
    bridgeClient?.sendCapabilitiesUpdate()
    emitBridgeState()
  }

  let showOrCreateWindow = () => {}
  let quickEntry: QuickEntryWindowController | null = null

  const shortcutManager = new GlobalShortcutManager({
    onKillSwitch: triggerEmergencyStop,
    onQuickEntry: () => {
      if (quickEntry) {
        quickEntry.toggle()
      } else {
        showOrCreateWindow()
      }
    },
  })
  shortcutManager.apply(settings.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS)
  applyLoginItemSettings(Boolean(settings.openAtLogin), app)

  registerPolicyAndCheckpointIpc({
    ipcMain,
    policy,
    checkpointManager,
    emitBridgeState,
  })

  ipcMain.handle('cubeplex:bridge:get-state', () => buildBridgeSnapshot())
  ipcMain.handle('cubeplex:bridge:add-root-dialog', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Authorize Local Folder for CubePlex',
    })
    if (res.canceled || res.filePaths.length === 0) return null
    const added = policy.addRoot(res.filePaths[0])
    fsRunner.bumpEpoch()
    bridgeClient.sendCapabilitiesUpdate()
    emitBridgeState()
    return added
  })
  ipcMain.handle('cubeplex:bridge:remove-root', (_ev, rootId: string) => {
    if (typeof rootId !== 'string' || !rootId) return
    policy.removeRoot(rootId)
    fsRunner.bumpEpoch()
    bridgeClient.sendCapabilitiesUpdate()
    emitBridgeState()
  })
  ipcMain.handle('cubeplex:bridge:set-approval-mode', (_ev, mode: DesktopApprovalMode) => {
    if (mode !== 'ask' && mode !== 'trust_session' && mode !== 'full_auto') return
    policy.setApprovalMode(mode)
    emitBridgeState()
  })
  ipcMain.handle('cubeplex:bridge:kill-switch', () => {
    triggerEmergencyStop()
  })
  ipcMain.handle('cubeplex:bridge:resume-kill-switch', () => {
    resumeFromKillSwitch()
  })
  ipcMain.handle('cubeplex:bridge:browser-disconnect-tab', async (_ev, tabId: string) => {
    if (typeof tabId !== 'string' || !tabId) return
    await browserAdapter.disconnectTab(tabId)
  })
  ipcMain.handle('cubeplex:bridge:browser-disconnect-all', async () => {
    await browserAdapter.disconnectAll()
  })
  ipcMain.handle('cubeplex:bridge:browser-reveal-extension', () => {
    const dir = bundledExtensionDir ?? syncBundledExtensionDir(dataDir)
    if (!dir) return { ok: false, path: null }
    shell.showItemInFolder(dir)
    return { ok: true, path: dir }
  })
  ipcMain.handle(
    'cubeplex:bridge:browser-open-extensions-page',
    (_ev, browser?: 'chrome' | 'edge' | 'arc') => openBrowserExtensionsPage(browser),
  )
  ipcMain.handle('cubeplex:bridge:browser-get-pending-pairings', () =>
    browserAdapter.listPendingPairings(),
  )
  ipcMain.handle(
    'cubeplex:bridge:browser-respond-pairing',
    (_ev, requestId: string, approved: boolean) => {
      if (typeof requestId !== 'string' || !requestId) return false
      return browserAdapter.respondToPairing(requestId, Boolean(approved))
    },
  )
  ipcMain.handle('cubeplex:bridge:set-gui-enabled', (_ev, enabled: boolean) => {
    guiAdapter.setEnabled(Boolean(enabled))
    settings = {
      ...settings,
      guiControlEnabled: guiAdapter.getSnapshot().enabled,
    }
    try {
      saveSettings(dataDir, settings)
    } catch {
      // ignore persistence errors
    }
  })
  ipcMain.handle('cubeplex:bridge:refresh-gui-status', () => guiAdapter.refreshAvailability())
  ipcMain.handle(
    'cubeplex:bridge:open-privacy-settings',
    async (_ev, pane: 'accessibility' | 'screen') => {
      if (process.platform !== 'darwin') return
      if (pane !== 'accessibility' && pane !== 'screen') {
        throw new Error(`Unsupported privacy settings pane: ${String(pane)}`)
      }
      // Trigger macOS TCC registration so CubePlex Desktop appears in the System Settings list.
      if (pane === 'accessibility') {
        try {
          systemPreferences.isTrustedAccessibilityClient(true)
        } catch {
          // Best-effort registration; continue opening System Settings.
        }
      } else {
        try {
          await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1, height: 1 },
          })
        } catch {
          // Expected when Screen Recording is not yet granted; still registers the app in TCC.
        }
      }
      const target =
        pane === 'accessibility'
          ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
          : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      await shell.openExternal(target)
      guiAdapter.refreshAvailability()
    },
  )

  ipcMain.handle('cubeplex:profiles:list', () => profiles.list())
  ipcMain.handle('cubeplex:profiles:add', async (_ev, url: string, label?: string) => {
    const added = await profiles.add(url, label)
    sendToWindow('cubeplex:auth-changed', auth.getState(profiles.list().activeProfileId))
    return added
  })
  ipcMain.handle('cubeplex:profiles:switch', (_ev, profileId: string) => {
    profiles.switchActive(profileId)
    const nextState = auth.getState(profileId)
    sendToWindow('cubeplex:auth-changed', nextState)
    syncBridgeWithAuth(nextState)
  })
  ipcMain.handle('cubeplex:profiles:remove', (_ev, profileId: string) => {
    profiles.remove(profileId)
    auth.clearProfile(profileId)
    const nextState = auth.getState(profiles.list().activeProfileId)
    sendToWindow('cubeplex:auth-changed', nextState)
    syncBridgeWithAuth(nextState)
  })

  ipcMain.handle('cubeplex:auth:get-state', () => auth.getState())
  ipcMain.handle('cubeplex:auth:start-login', (_ev, profileId: string) =>
    auth.startLogin(profileId),
  )
  ipcMain.handle('cubeplex:auth:get-access-token', (_ev, profileId?: string) =>
    auth.getAccessToken(profileId),
  )
  ipcMain.handle('cubeplex:auth:refresh', (_ev, profileId?: string) =>
    auth.refreshAccessToken(profileId),
  )
  ipcMain.handle('cubeplex:auth:logout', (_ev, profileId?: string) => auth.logout(profileId))

  const syncAppMenu = () => {
    installApplicationMenu({
      locale: settings.locale,
      onNewChat: () => {
        showOrCreateWindow()
        sendOrQueueToWindow('cubeplex:app:new-chat', null)
      },
      onOpenSettings: () => {
        showOrCreateWindow()
        sendOrQueueToWindow('cubeplex:app:open-settings', null)
      },
      onQuit: () => {
        isQuitting = true
        app.quit()
      },
    })
  }

  ipcMain.handle('cubeplex:app:renderer-ready', () => {
    rendererReady = true
    flushPendingWindowEvents()
  })

  ipcMain.handle('cubeplex:settings:get', () => settings)
  ipcMain.handle('cubeplex:settings:update', (_ev, patch: Partial<DesktopSettings>) => {
    const prevOpenAtLogin = Boolean(settings.openAtLogin)
    const prevLocale = settings.locale
    const hasShortcutsPatch = Boolean(
      patch && typeof patch === 'object' && 'shortcuts' in patch && patch.shortcuts,
    )
    settings = sanitizeSettingsPatch(settings, patch)
    if (Boolean(settings.openAtLogin) !== prevOpenAtLogin) {
      applyLoginItemSettings(Boolean(settings.openAtLogin), app)
    }
    if (hasShortcutsPatch) {
      const result = shortcutManager.apply(settings.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS)
      settings = { ...settings, shortcuts: result.shortcuts }
    }
    saveSettings(dataDir, settings)
    if (settings.locale !== prevLocale) {
      trayManager?.update({ locale: settings.locale })
      syncAppMenu()
    }
    return settings
  })

  ipcMain.handle('cubeplex:shortcuts:get-status', () => shortcutManager.getStatus())
  ipcMain.handle('cubeplex:shortcuts:update', (_ev, patch: Partial<DesktopShortcuts>) => {
    const nextShortcuts = sanitizeShortcutsPatch(
      settings.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS,
      patch,
    )
    const result = shortcutManager.apply(nextShortcuts)
    settings = { ...settings, shortcuts: result.shortcuts }
    saveSettings(dataDir, settings)
    return result
  })
  ipcMain.handle('cubeplex:shortcuts:reset', () => {
    const result = shortcutManager.reset()
    settings = { ...settings, shortcuts: result.shortcuts }
    saveSettings(dataDir, settings)
    return result
  })
  ipcMain.handle('cubeplex:power:set-active-run', (_ev, active: boolean) => {
    powerBlocker.setActiveRun(Boolean(active))
  })

  ipcMain.handle('cubeplex:shell:open-external', async (_ev, url: string) => {
    if (!isAllowedExternalUrl(url)) {
      throw new Error('Only http(s) URLs can be opened externally')
    }
    await shell.openExternal(url)
  })
  ipcMain.handle('cubeplex:shell:reveal-in-file-manager', (_ev, targetPath: string) => {
    const guiBinaryPath = guiAdapter.getSnapshot().binaryPath
    const allowedDirs = [
      app.getPath('home'),
      ...policy.listRoots().map((r) => r.path),
      ...(guiBinaryPath ? [path.dirname(guiBinaryPath)] : []),
    ]
    const safePath = validateSafeLocalPath(targetPath, allowedDirs)
    shell.showItemInFolder(safePath)
  })
  ipcMain.handle('cubeplex:shell:open-in-terminal', (_ev, targetPath: string) => {
    const allowedDirs = [app.getPath('home'), ...policy.listRoots().map((r) => r.path)]
    const safePath = validateSafeLocalPath(targetPath, allowedDirs)
    const dirPath =
      fs.existsSync(safePath) && fs.statSync(safePath).isDirectory()
        ? safePath
        : path.dirname(safePath)
    if (process.platform === 'darwin') {
      execFile('open', ['-a', 'Terminal', dirPath], () => {})
    } else if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', 'cmd.exe', '/K'], { cwd: dirPath }, () => {})
    }
  })

  const notificationService = new DesktopNotificationService({
    isWindowFocused: () =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    focusMainWindow: () => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    },
  })

  const floatingKillBar = new FloatingKillBarController({
    onEmergencyStop: () => {
      floatingKillBar.hide()
      bridgeClient.triggerEmergencyStop()
      emitBridgeState()
    },
  })

  const updateManager = new DesktopUpdateManager({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    onStateChanged: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cubeplex:updater-changed', state)
      }
    },
  })

  ipcMain.handle(
    'cubeplex:notifications:notify',
    (
      _ev,
      payload: {
        kind: 'hitl_approval' | 'local_approval' | 'run_completed' | 'run_failed'
        title: string
        body: string
      },
    ) => {
      if (!payload || typeof payload !== 'object') return
      const validKinds = new Set(['hitl_approval', 'local_approval', 'run_completed', 'run_failed'])
      if (typeof payload.kind !== 'string' || !validKinds.has(payload.kind)) return
      if (typeof payload.title !== 'string' || typeof payload.body !== 'string') return
      notificationService.notify({
        kind: payload.kind === 'hitl_approval' ? 'ask_user' : payload.kind,
        title: payload.title,
        body: payload.body,
      })
    },
  )
  ipcMain.handle('cubeplex:updater:get-state', () => updateManager.getState())
  ipcMain.handle('cubeplex:updater:check', () => updateManager.checkForUpdates())
  ipcMain.handle('cubeplex:updater:download', () => updateManager.downloadUpdate())
  ipcMain.handle('cubeplex:updater:quit-and-install', (_ev, opts: { hasActiveRuns: boolean }) =>
    updateManager.quitAndInstall({ hasActiveRuns: Boolean(opts?.hasActiveRuns) }),
  )
  ipcMain.handle('cubeplex:updater:notify-idle', () => {
    updateManager.notifyActiveRunsIdle()
  })
  ipcMain.handle('cubeplex:killbar:show', (_ev, actionText: string) => {
    if (typeof actionText !== 'string') return
    floatingKillBar.show(actionText, settings.locale)
  })
  ipcMain.handle('cubeplex:killbar:hide', () => {
    floatingKillBar.hide()
  })

  const rawDevServerUrl = !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : undefined
  const devServerUrl =
    rawDevServerUrl &&
    /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?(\/|$)/.test(rawDevServerUrl)
      ? rawDevServerUrl
      : undefined
  const distIndexPath = path.join(__dirname, '../../dist/index.html')
  const allowedOrigin = devServerUrl ? new URL(devServerUrl).origin : null
  const allowedFileUrl = pathToFileURL(distIndexPath).href

  quickEntry = new QuickEntryWindowController({
    preloadPath: path.join(__dirname, '../preload/index.js'),
    devServerUrl,
    distIndexPath,
    onSubmit: (payload) => {
      showOrCreateWindow()
      sendOrQueueToWindow('cubeplex:app:quick-entry-submit', payload)
    },
    onOpenMainWindow: showOrCreateWindow,
  })
  registerQuickEntryAndFilesIpc({
    ipcMain,
    quickEntry,
    localFileIndex,
  })

  const cspHeader = buildContentSecurityPolicy(allowedOrigin)
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const cleanUrl = details.url.split('#')[0].split('?')[0]
    let matchesApp = false
    if (allowedOrigin) {
      try {
        matchesApp = new URL(details.url).origin === allowedOrigin
      } catch {
        matchesApp = false
      }
    } else {
      matchesApp = cleanUrl === allowedFileUrl
    }
    if (matchesApp) {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [cspHeader],
        },
      })
      return
    }
    callback({ responseHeaders: details.responseHeaders })
  })

  const isAllowedAppNavigation = (targetUrl: string): boolean => {
    try {
      const parsed = new URL(targetUrl)
      if (allowedOrigin && parsed.origin === allowedOrigin) return true
      if (!allowedOrigin && parsed.href.split('#')[0].split('?')[0] === allowedFileUrl) return true
      return false
    } catch {
      return false
    }
  }

  const createWindow = () => {
    const appIconPath = path.resolve(__dirname, '../../assets/icon.png')
    const appIcon = fs.existsSync(appIconPath) ? nativeImage.createFromPath(appIconPath) : null
    if (process.platform === 'darwin' && appIcon && !appIcon.isEmpty()) {
      app.dock?.setIcon(appIcon)
    }

    const savedWindowState = windowStateStore.load()

    mainWindow = new BrowserWindow({
      width: savedWindowState.width,
      height: savedWindowState.height,
      ...(savedWindowState.x !== undefined && savedWindowState.y !== undefined
        ? { x: savedWindowState.x, y: savedWindowState.y }
        : {}),
      minWidth: 960,
      minHeight: 640,
      ...(appIcon && !appIcon.isEmpty() ? { icon: appIcon } : {}),
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    if (savedWindowState.isMaximized) {
      mainWindow.maximize()
    }
    stopTrackingWindowState?.()
    stopTrackingWindowState = windowStateStore.track(mainWindow)

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedAppNavigation(targetUrl)) {
        event.preventDefault()
      }
    })

    mainWindow.webContents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame) {
        if (!isAllowedAppNavigation(details.url)) {
          details.preventDefault()
        }
        return
      }
      if (
        details.url.startsWith('cubeplex-preview://') ||
        details.url === 'about:srcdoc' ||
        details.url.startsWith('https://view.officeapps.live.com/')
      ) {
        return
      }
      // Allow embedded Cloud Sandbox live browser / terminal panels on the active server origin.
      try {
        const activeBase = profiles.getActive().baseUrl
        const activeOrigin = new URL(activeBase).origin
        const target = new URL(details.url)
        if (target.origin === activeOrigin && target.pathname.startsWith('/sandbox-panel/')) {
          return
        }
      } catch {
        // Fall through to deny on malformed URL.
      }
      details.preventDefault()
    })

    mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        rendererReady = false
        resolveAllPendingApprovalsAsDeny()
      }
    })

    mainWindow.webContents.on('render-process-gone', () => {
      rendererReady = false
      resolveAllPendingApprovalsAsDeny()
    })

    mainWindow.on('close', (event) => {
      if (!isQuitting && settings.hideToTrayOnClose) {
        event.preventDefault()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.hide()
        }
      }
    })

    mainWindow.on('closed', () => {
      rendererReady = false
      stopTrackingWindowState?.()
      stopTrackingWindowState = null
      resolveAllPendingApprovalsAsDeny()
      mainWindow = null
    })

    if (devServerUrl) {
      void mainWindow.loadURL(devServerUrl)
    } else {
      void mainWindow.loadFile(distIndexPath)
    }
  }

  showOrCreateWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }

  const trayTemplatePath = path.resolve(__dirname, '../../assets/trayTemplate.png')
  const trayIconPath =
    process.platform === 'darwin' && fs.existsSync(trayTemplatePath)
      ? trayTemplatePath
      : path.resolve(__dirname, '../../assets/icon.png')
  trayManager = new TrayManager({
    iconPath: trayIconPath,
    initialState: {
      bridgeStatus: bridgeClient.getStatus(),
      killSwitchActive: policy.isKillSwitchActive(),
      pendingApprovalCount: approvalManager.listPending().length,
      locale: settings.locale,
    },
    handlers: {
      onShowWindow: showOrCreateWindow,
      onNewChat: () => {
        showOrCreateWindow()
        sendOrQueueToWindow('cubeplex:app:new-chat', null)
      },
      onTriggerKillSwitch: triggerEmergencyStop,
      onResumeKillSwitch: resumeFromKillSwitch,
      onQuit: () => {
        isQuitting = true
        app.quit()
      },
    },
  })

  syncAppMenu()
  createWindow()

  deepLinkHandler = (url: string) => {
    void auth.handleDeepLinkCallback(url)
    showOrCreateWindow()
  }
  if (pendingDeepLinkUrl) {
    const queued = pendingDeepLinkUrl
    pendingDeepLinkUrl = null
    deepLinkHandler(queued)
  }

  app.on('second-instance', (_event, argv) => {
    const deepLink = argv.find((arg) => arg.startsWith('cubeplex://'))
    if (deepLink) {
      void auth.handleDeepLinkCallback(deepLink)
    }
    showOrCreateWindow()
  })

  app.on('activate', showOrCreateWindow)

  app.on('before-quit', () => {
    isQuitting = true
    stopTrackingWindowState?.()
    stopTrackingWindowState = null
    resolveAllPendingApprovalsAsDeny()
    powerBlocker.dispose()
    shortcutManager.dispose()
    quickEntry?.dispose()
    trayManager?.dispose()
    floatingKillBar.dispose()
    notificationService.dispose()
    updateManager.dispose()
    bridgeClient.stop()
    shellRunner.killAll()
    guiAdapter.killAll()
    void browserAdapter.close()
    auth.dispose()
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  // Register before app.whenReady() so macOS cold-start deep links are never dropped.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (deepLinkHandler) {
      deepLinkHandler(url)
    } else {
      pendingDeepLinkUrl = url
    }
  })
  void bootstrap()
}
