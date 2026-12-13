import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  safeStorage,
  session,
  shell,
  Tray,
} from 'electron'
import { DesktopAuthManager, type TokenCipher } from './auth'
import { ProfileStore } from './profiles'
import type { AuthState, DesktopPlatform, DesktopSettings } from '../shared/types'

const DEFAULT_SETTINGS: DesktopSettings = {
  hideToTrayOnClose: false,
  theme: 'system',
  locale: 'en',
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

function sanitizeSettingsPatch(current: DesktopSettings, patch: unknown): DesktopSettings {
  if (!patch || typeof patch !== 'object') return current
  const raw = patch as Record<string, unknown>
  return {
    hideToTrayOnClose:
      typeof raw.hideToTrayOnClose === 'boolean'
        ? raw.hideToTrayOnClose
        : current.hideToTrayOnClose,
    theme:
      typeof raw.theme === 'string' && VALID_THEMES.has(raw.theme as DesktopSettings['theme'])
        ? (raw.theme as DesktopSettings['theme'])
        : current.theme,
    locale:
      typeof raw.locale === 'string' && VALID_LOCALES.has(raw.locale as DesktopSettings['locale'])
        ? (raw.locale as DesktopSettings['locale'])
        : current.locale,
  }
}

function buildContentSecurityPolicy(devServerOrigin: string | null): string {
  if (devServerOrigin) {
    return [
      `default-src 'self' ${devServerOrigin}`,
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${devServerOrigin}`,
      `style-src 'self' 'unsafe-inline' ${devServerOrigin}`,
      `img-src 'self' data: blob: ${devServerOrigin}`,
      `font-src 'self' data: ${devServerOrigin}`,
      `connect-src 'self' ${devServerOrigin} https: http://127.0.0.1:* http://localhost:* wss: ws://127.0.0.1:* ws://localhost:*`,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https: http://127.0.0.1:* http://localhost:* wss: ws://127.0.0.1:* ws://localhost:*",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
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
  const resolvedTarget = fs.realpathSync(targetPath)
  const isAllowed = allowedDirs.some((dir) => {
    try {
      const resolvedDir = fs.realpathSync(dir)
      const rel = path.relative(resolvedDir, resolvedTarget)
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
    } catch {
      return false
    }
  })
  if (!isAllowed) {
    throw new Error('Path is outside allowed directories')
  }
  return resolvedTarget
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let pendingDeepLinkUrl: string | null = null
let deepLinkHandler: ((url: string) => void) | null = null

function sendToWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function resolvePlatform(): DesktopPlatform {
  return process.platform === 'win32' ? 'windows' : 'macos'
}

function loadSettings(dataDir: string): DesktopSettings {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<DesktopSettings>
    return {
      hideToTrayOnClose: parsed.hideToTrayOnClose ?? DEFAULT_SETTINGS.hideToTrayOnClose,
      theme: parsed.theme ?? DEFAULT_SETTINGS.theme,
      locale: parsed.locale ?? DEFAULT_SETTINGS.locale,
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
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

  const dataDir = path.join(app.getPath('userData'), 'cubeplex-desktop')
  let settings = loadSettings(dataDir)
  const profiles = new ProfileStore(dataDir)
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

  auth.onAuthChanged((state: AuthState) => {
    sendToWindow('cubeplex:auth-changed', state)
  })

  ipcMain.handle('cubeplex:profiles:list', () => profiles.list())
  ipcMain.handle('cubeplex:profiles:add', async (_ev, url: string, label?: string) => {
    const added = await profiles.add(url, label)
    sendToWindow('cubeplex:auth-changed', auth.getState(profiles.list().activeProfileId))
    return added
  })
  ipcMain.handle('cubeplex:profiles:switch', (_ev, profileId: string) => {
    profiles.switchActive(profileId)
    sendToWindow('cubeplex:auth-changed', auth.getState(profileId))
  })
  ipcMain.handle('cubeplex:profiles:remove', (_ev, profileId: string) => {
    profiles.remove(profileId)
    auth.clearProfile(profileId)
    sendToWindow('cubeplex:auth-changed', auth.getState(profiles.list().activeProfileId))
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

  ipcMain.handle('cubeplex:settings:get', () => settings)
  ipcMain.handle('cubeplex:settings:update', (_ev, patch: Partial<DesktopSettings>) => {
    settings = sanitizeSettingsPatch(settings, patch)
    saveSettings(dataDir, settings)
    return settings
  })

  ipcMain.handle('cubeplex:shell:open-external', async (_ev, url: string) => {
    if (!isAllowedExternalUrl(url)) {
      throw new Error('Only http(s) URLs can be opened externally')
    }
    await shell.openExternal(url)
  })
  ipcMain.handle('cubeplex:shell:reveal-in-file-manager', (_ev, targetPath: string) => {
    const safePath = validateSafeLocalPath(targetPath, [app.getPath('home')])
    shell.showItemInFolder(safePath)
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

  if (allowedOrigin) {
    const cspHeader = buildContentSecurityPolicy(allowedOrigin)
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.startsWith(allowedOrigin)) {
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
  }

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
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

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

    mainWindow.on('close', (event) => {
      if (!isQuitting && settings.hideToTrayOnClose) {
        event.preventDefault()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.hide()
        }
      }
    })

    mainWindow.on('closed', () => {
      mainWindow = null
    })

    if (devServerUrl) {
      void mainWindow.loadURL(devServerUrl)
    } else {
      void mainWindow.loadFile(distIndexPath)
    }
  }

  const showOrCreateWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }

  tray = new Tray(nativeImage.createEmpty())
  tray.setToolTip('CubePlex Desktop')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Show CubePlex Desktop',
        click: showOrCreateWindow,
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ]),
  )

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
