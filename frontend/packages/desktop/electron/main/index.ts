import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } from 'electron'
import { DesktopAuthManager, type TokenCipher } from './auth'
import { ProfileStore } from './profiles'
import type { AuthState, DesktopPlatform, DesktopSettings } from '../shared/types'

const DEFAULT_SETTINGS: DesktopSettings = {
  hideToTrayOnClose: true,
  theme: 'system',
  locale: 'en',
}

function createSafeStorageCipher(): TokenCipher {
  return {
    encrypt(plaintext: string): string {
      if (safeStorage.isEncryptionAvailable()) {
        return `enc:${safeStorage.encryptString(plaintext).toString('base64')}`
      }
      return `b64:${Buffer.from(plaintext, 'utf-8').toString('base64')}`
    },
    decrypt(ciphertext: string): string {
      if (ciphertext.startsWith('enc:') && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(ciphertext.slice(4), 'base64'))
      }
      if (ciphertext.startsWith('b64:')) {
        return Buffer.from(ciphertext.slice(4), 'base64').toString('utf-8')
      }
      throw new Error('Unsupported token encoding')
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

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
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
    mainWindow?.webContents.send('cubeplex:auth-changed', state)
  })

  ipcMain.handle('cubeplex:profiles:list', () => profiles.list())
  ipcMain.handle('cubeplex:profiles:add', (_ev, url: string, label?: string) =>
    profiles.add(url, label),
  )
  ipcMain.handle('cubeplex:profiles:switch', (_ev, profileId: string) => {
    profiles.switchActive(profileId)
    mainWindow?.webContents.send('cubeplex:auth-changed', auth.getState(profileId))
  })
  ipcMain.handle('cubeplex:profiles:remove', (_ev, profileId: string) => {
    profiles.remove(profileId)
  })

  ipcMain.handle('cubeplex:auth:get-state', () => auth.getState())
  ipcMain.handle('cubeplex:auth:start-login', (_ev, profileId: string) =>
    auth.startLogin(profileId),
  )
  ipcMain.handle('cubeplex:auth:get-access-token', () => auth.getAccessToken())
  ipcMain.handle('cubeplex:auth:refresh', () => auth.refreshAccessToken())
  ipcMain.handle('cubeplex:auth:logout', () => auth.logout())

  ipcMain.handle('cubeplex:settings:get', () => settings)
  ipcMain.handle('cubeplex:settings:update', (_ev, patch: Partial<DesktopSettings>) => {
    settings = { ...settings, ...patch }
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
    if (typeof targetPath === 'string' && targetPath.length > 0) {
      shell.showItemInFolder(targetPath)
    }
  })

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

    mainWindow.on('close', (event) => {
      if (!isQuitting && settings.hideToTrayOnClose) {
        event.preventDefault()
        mainWindow?.hide()
      }
    })

    const devServerUrl = process.env.VITE_DEV_SERVER_URL
    if (devServerUrl) {
      void mainWindow.loadURL(devServerUrl)
    } else {
      void mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'))
    }
  }

  tray = new Tray(nativeImage.createEmpty())
  tray.setToolTip('CubePlex Desktop')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Show CubePlex Desktop',
        click: () => {
          if (!mainWindow) createWindow()
          mainWindow?.show()
          mainWindow?.focus()
        },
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

  app.on('open-url', (event, url) => {
    event.preventDefault()
    void auth.handleDeepLinkCallback(url)
    mainWindow?.show()
    mainWindow?.focus()
  })

  app.on('second-instance', (_event, argv) => {
    const deepLink = argv.find((arg) => arg.startsWith('cubeplex://'))
    if (deepLink) {
      void auth.handleDeepLinkCallback(deepLink)
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.on('activate', () => {
    if (!mainWindow) {
      createWindow()
    } else {
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.on('before-quit', () => {
    isQuitting = true
    auth.dispose()
  })
}

void bootstrap()
