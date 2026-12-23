import { pathToFileURL } from 'node:url'
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron'
import type { LocalFileIndex } from '../bridge/localFileIndex'

export const QUICK_ENTRY_WIDTH = 640
export const QUICK_ENTRY_MIN_HEIGHT = 120
export const QUICK_ENTRY_MAX_HEIGHT = 320

export const QUICK_ENTRY_IPC_CHANNELS = {
  submit: 'cubeplex:quick-entry:submit',
  dismiss: 'cubeplex:quick-entry:dismiss',
  resize: 'cubeplex:quick-entry:resize',
  openMain: 'cubeplex:quick-entry:open-main',
  captureScreen: 'cubeplex:quick-entry:capture-screen',
  filesListDir: 'cubeplex:files:list-dir',
  filesSearch: 'cubeplex:files:search',
  filesReadPreview: 'cubeplex:files:read-preview',
} as const

export interface QuickEntrySubmitPayload {
  prompt: string
  attachScreenContext: boolean
  screenThumbnailDataUrl?: string | null
}

export interface QuickEntrySubmitResult {
  ok: boolean
  attachedScreen: boolean
}

export interface QuickEntryWindowLike {
  isDestroyed(): boolean
  isVisible(): boolean
  getBounds?(): Rectangle
  setBounds(bounds: Rectangle): void
  setAlwaysOnTop(flag: boolean, level?: 'floating' | 'screen-saver' | 'normal'): void
  setVisibleOnAllWorkspaces?(
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ): void
  loadURL(url: string): Promise<void> | void
  loadFile?(filePath: string, options?: { query?: Record<string, string> }): Promise<void> | void
  show(): void
  focus(): void
  hide(): void
  close(): void
  on(event: string, listener: (...args: unknown[]) => void): unknown
  webContents: {
    on(event: string, listener: (...args: unknown[]) => void): unknown
    send?(channel: string, ...args: unknown[]): void
    setWindowOpenHandler?(handler: () => { action: 'deny' }): void
  }
}

export interface QuickEntryWindowOptions {
  preloadPath?: string
  devServerUrl?: string
  distIndexPath?: string
  onSubmit: (payload: QuickEntrySubmitPayload) => void | Promise<void>
  onOpenMainWindow?: () => void
  /** Optional window factory for testing or custom Electron environments. */
  createWindow?: (options: BrowserWindowConstructorOptions) => QuickEntryWindowLike
  /** Optional active-cursor display workArea getter for testing. */
  getCursorDisplayWorkArea?: () => Rectangle | null
  /** Optional screen capture override for testing. */
  captureScreen?: () => Promise<string | null>
}

interface DesktopCapturerSourceLike {
  thumbnail: {
    isEmpty(): boolean
    toDataURL(): string
  }
}

export interface DesktopCapturerLike {
  getSources(opts: {
    types: Array<'screen' | 'window'>
    thumbnailSize?: { width: number; height: number }
  }): Promise<DesktopCapturerSourceLike[]>
}

export interface SystemPreferencesLike {
  getMediaAccessStatus?(mediaType: 'screen' | 'microphone' | 'camera'): string
}

interface ElectronModuleSubset {
  BrowserWindow?: new (options: BrowserWindowConstructorOptions) => BrowserWindow
  screen?: {
    getCursorScreenPoint(): { x: number; y: number }
    getDisplayNearestPoint(point: { x: number; y: number }): { workArea: Rectangle }
    getPrimaryDisplay(): { workArea: Rectangle }
  }
  desktopCapturer?: DesktopCapturerLike
  systemPreferences?: SystemPreferencesLike
}

function loadElectronSafely(): ElectronModuleSubset | null {
  if (!process.versions?.electron) return null
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(moduleName) as ElectronModuleSubset
  } catch {
    return null
  }
}

export function clampQuickEntryHeight(height: number): number {
  if (!Number.isFinite(height)) return QUICK_ENTRY_MIN_HEIGHT
  return Math.max(QUICK_ENTRY_MIN_HEIGHT, Math.min(QUICK_ENTRY_MAX_HEIGHT, Math.round(height)))
}

export function computeQuickEntryBounds(
  workArea: Rectangle,
  height = QUICK_ENTRY_MIN_HEIGHT,
): Rectangle {
  const clampedHeight = clampQuickEntryHeight(height)
  const width = Math.min(QUICK_ENTRY_WIDTH, Math.max(320, workArea.width - 32))
  const x = Math.round(workArea.x + (workArea.width - width) / 2)
  const idealTopOffset = Math.max(48, Math.round(workArea.height * 0.24))
  const maxTopOffset = Math.max(0, workArea.height - clampedHeight - 24)
  const y = Math.round(workArea.y + Math.min(idealTopOffset, maxTopOffset))
  return { x, y, width, height: clampedHeight }
}

export function buildQuickEntryDevUrl(devServerUrl: string): string {
  try {
    const parsed = new URL(devServerUrl)
    parsed.searchParams.set('mode', 'quick-entry')
    return parsed.toString()
  } catch {
    const sep = devServerUrl.includes('?') ? '&' : '?'
    return `${devServerUrl}${sep}mode=quick-entry`
  }
}

/**
 * Safely capture a thumbnail data URL of the active display using Electron's
 * desktopCapturer. Returns `null` if Screen Recording permission is denied or
 * desktopCapturer is unavailable.
 */
export async function captureActiveScreenThumbnail(opts?: {
  desktopCapturer?: DesktopCapturerLike | null
  systemPreferences?: SystemPreferencesLike | null
  platform?: NodeJS.Platform
  thumbnailSize?: { width: number; height: number }
}): Promise<string | null> {
  const platform = opts?.platform ?? process.platform
  const electron =
    opts?.desktopCapturer !== undefined || opts?.systemPreferences !== undefined
      ? null
      : loadElectronSafely()

  const sysPrefs = opts?.systemPreferences ?? electron?.systemPreferences
  if (platform === 'darwin' && typeof sysPrefs?.getMediaAccessStatus === 'function') {
    try {
      const status = sysPrefs.getMediaAccessStatus('screen')
      if (status === 'denied' || status === 'restricted') {
        return null
      }
    } catch {
      return null
    }
  }

  const capturer = opts?.desktopCapturer ?? electron?.desktopCapturer
  if (!capturer || typeof capturer.getSources !== 'function') {
    return null
  }

  try {
    const sources = await capturer.getSources({
      types: ['screen'],
      thumbnailSize: opts?.thumbnailSize ?? { width: 1280, height: 720 },
    })
    for (const source of sources) {
      if (source?.thumbnail && !source.thumbnail.isEmpty()) {
        const dataUrl = source.thumbnail.toDataURL()
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
          return dataUrl
        }
      }
    }
    return null
  } catch {
    return null
  }
}

export class QuickEntryWindowController {
  private readonly preloadPath?: string
  private readonly devServerUrl?: string
  private readonly distIndexPath?: string
  private readonly onSubmit: (payload: QuickEntrySubmitPayload) => void | Promise<void>
  private readonly onOpenMainWindow?: () => void
  private readonly createWindowFn?: (
    options: BrowserWindowConstructorOptions,
  ) => QuickEntryWindowLike
  private readonly getCursorDisplayWorkAreaFn?: () => Rectangle | null
  private readonly captureScreenFn: () => Promise<string | null>
  private readonly hasCustomCaptureFn: boolean

  private overlayWindow: QuickEntryWindowLike | null = null
  private visible = false
  private currentHeight = QUICK_ENTRY_MIN_HEIGHT
  private loaded = false
  private preCapturedScreenPromise: Promise<string | null> | null = null
  private showSeq = 0

  constructor(opts: QuickEntryWindowOptions) {
    this.preloadPath = opts.preloadPath
    this.devServerUrl = opts.devServerUrl
    this.distIndexPath = opts.distIndexPath
    this.onSubmit = opts.onSubmit
    this.onOpenMainWindow = opts.onOpenMainWindow
    this.createWindowFn = opts.createWindow
    this.getCursorDisplayWorkAreaFn = opts.getCursorDisplayWorkArea
    this.hasCustomCaptureFn = Boolean(opts.captureScreen)
    this.captureScreenFn = opts.captureScreen ?? (() => captureActiveScreenThumbnail())
  }

  private resolveCursorWorkArea(): Rectangle | null {
    if (this.getCursorDisplayWorkAreaFn) {
      try {
        return this.getCursorDisplayWorkAreaFn()
      } catch {
        return null
      }
    }
    const electron = loadElectronSafely()
    try {
      if (electron?.screen) {
        const point = electron.screen.getCursorScreenPoint()
        return electron.screen.getDisplayNearestPoint(point).workArea
      }
    } catch {
      try {
        return electron?.screen?.getPrimaryDisplay().workArea ?? null
      } catch {
        return null
      }
    }
    return null
  }

  private ensureWindow(): QuickEntryWindowLike | null {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      return this.overlayWindow
    }

    const workArea = this.resolveCursorWorkArea()
    const bounds = workArea
      ? computeQuickEntryBounds(workArea, this.currentHeight)
      : { x: 0, y: 0, width: QUICK_ENTRY_WIDTH, height: this.currentHeight }

    const options: BrowserWindowConstructorOptions = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      frame: false,
      transparent: true,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      show: false,
      webPreferences: {
        ...(this.preloadPath ? { preload: this.preloadPath } : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    }

    let win: QuickEntryWindowLike | null = null
    try {
      if (this.createWindowFn) {
        win = this.createWindowFn(options)
      } else {
        const electron = loadElectronSafely()
        if (!electron?.BrowserWindow) return null
        win = new electron.BrowserWindow(options)
      }
    } catch {
      return null
    }

    try {
      win.setAlwaysOnTop(true, 'floating')
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
    } catch {
      // Non-fatal on platforms or mocks without workspace pinning support.
    }

    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))

    win.webContents.on('will-navigate', (event: unknown, targetUrl: unknown) => {
      if (typeof targetUrl !== 'string') {
        ;(event as { preventDefault?: () => void } | null)?.preventDefault?.()
        return
      }
      let allowed = false
      try {
        const parsed = new URL(targetUrl)
        if (this.devServerUrl) {
          allowed = parsed.origin === new URL(this.devServerUrl).origin
        } else if (this.distIndexPath) {
          const clean = parsed.href.split('#')[0].split('?')[0]
          allowed = clean === pathToFileURL(this.distIndexPath).href
        }
      } catch {
        allowed = false
      }
      if (!allowed) {
        ;(event as { preventDefault?: () => void } | null)?.preventDefault?.()
      }
    })

    win.webContents.on('before-input-event', (event: unknown, input: unknown) => {
      const key = (input as { key?: string; type?: string } | null)?.key
      const type = (input as { type?: string } | null)?.type
      if (key === 'Escape' && (!type || type === 'keyDown')) {
        ;(event as { preventDefault?: () => void } | null)?.preventDefault?.()
        this.hide()
      }
    })

    win.on('blur', () => {
      this.hide()
    })

    win.on('closed', () => {
      this.overlayWindow = null
      this.visible = false
      this.loaded = false
    })

    this.overlayWindow = win
    this.loaded = false
    return win
  }

  private loadContentIfNeeded(win: QuickEntryWindowLike): void {
    if (this.loaded) return
    this.loaded = true
    if (this.devServerUrl) {
      void win.loadURL(buildQuickEntryDevUrl(this.devServerUrl))
    } else if (this.distIndexPath && typeof win.loadFile === 'function') {
      void win.loadFile(this.distIndexPath, { query: { mode: 'quick-entry' } })
    } else if (this.distIndexPath) {
      void win.loadURL(`file://${this.distIndexPath}?mode=quick-entry`)
    }
  }

  private canPreCaptureScreen(): boolean {
    if (this.hasCustomCaptureFn) return false
    const electron = loadElectronSafely()
    if (!electron?.desktopCapturer) return false
    if (process.platform === 'darwin') {
      try {
        return electron.systemPreferences?.getMediaAccessStatus?.('screen') === 'granted'
      } catch {
        return false
      }
    }
    return true
  }

  show(): void {
    const win = this.ensureWindow()
    if (!win || win.isDestroyed()) return

    const workArea = this.resolveCursorWorkArea()
    if (workArea) {
      try {
        win.setBounds(computeQuickEntryBounds(workArea, this.currentHeight))
      } catch {
        // Ignore positioning failures if display changed mid-call.
      }
    }

    this.loadContentIfNeeded(win)
    const seq = ++this.showSeq
    const reveal = () => {
      if (seq !== this.showSeq || win.isDestroyed()) return
      try {
        win.show()
        win.focus()
        this.visible = true
        win.webContents.send?.('cubeplex:quick-entry:shown')
      } catch {
        this.visible = false
      }
    }

    if (this.canPreCaptureScreen()) {
      const capturePromise = this.captureScreenFn().catch(() => null)
      this.preCapturedScreenPromise = capturePromise
      // Wait briefly so the screen snapshot completes before Quick Entry draws on top.
      void Promise.race([
        capturePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 150)),
      ]).then(reveal)
      return
    }

    this.preCapturedScreenPromise = null
    reveal()
  }

  hide(): void {
    this.showSeq += 1
    this.visible = false
    this.preCapturedScreenPromise = null
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      try {
        this.overlayWindow.hide()
      } catch {
        // Ignore hide errors during teardown.
      }
    }
  }

  toggle(): void {
    if (this.visible) {
      this.hide()
    } else {
      this.show()
    }
  }

  isVisible(): boolean {
    return this.visible
  }

  resizeHeight(height: number): number {
    const clamped = clampQuickEntryHeight(height)
    this.currentHeight = clamped
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      try {
        const current = this.overlayWindow.getBounds?.()
        if (current) {
          this.overlayWindow.setBounds({
            x: current.x,
            y: current.y,
            width: current.width,
            height: clamped,
          })
        } else {
          const workArea = this.resolveCursorWorkArea()
          if (workArea) {
            this.overlayWindow.setBounds(computeQuickEntryBounds(workArea, clamped))
          }
        }
      } catch {
        // Ignore resize failures during teardown.
      }
    }
    return clamped
  }

  async submit(input: {
    prompt: string
    attachScreenContext?: boolean
  }): Promise<QuickEntrySubmitResult> {
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
    if (!prompt) {
      return { ok: false, attachedScreen: false }
    }
    const attachScreenContext = Boolean(input?.attachScreenContext)
    const preCaptured = this.preCapturedScreenPromise
    this.hide()

    let screenThumbnailDataUrl: string | null = null
    if (attachScreenContext) {
      if (preCaptured) {
        screenThumbnailDataUrl = await preCaptured
      }
      if (!screenThumbnailDataUrl) {
        if (!this.hasCustomCaptureFn) {
          // Give the OS compositor a brief beat to finish hiding the Quick Entry window.
          await new Promise<void>((resolve) => setTimeout(resolve, 120))
        }
        screenThumbnailDataUrl = await this.captureScreenFn()
      }
    }

    await this.onSubmit({
      prompt,
      attachScreenContext,
      screenThumbnailDataUrl,
    })

    return {
      ok: true,
      attachedScreen: Boolean(screenThumbnailDataUrl),
    }
  }

  openMainWindow(): void {
    this.hide()
    this.onOpenMainWindow?.()
  }

  dispose(): void {
    this.visible = false
    this.loaded = false
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      try {
        this.overlayWindow.close()
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.overlayWindow = null
  }
}

export interface IpcMainLike {
  handle(channel: string, listener: (_event: unknown, ...args: unknown[]) => unknown): void
}

export function registerQuickEntryAndFilesIpc(deps: {
  ipcMain: IpcMainLike
  quickEntry: QuickEntryWindowController
  localFileIndex: LocalFileIndex
}): string[] {
  const { ipcMain, quickEntry, localFileIndex } = deps

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.submit, async (_ev, rawPayload: unknown) => {
    const payload = (rawPayload ?? {}) as { prompt?: unknown; attachScreenContext?: unknown }
    return quickEntry.submit({
      prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
      attachScreenContext: Boolean(payload.attachScreenContext),
    })
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.dismiss, () => {
    quickEntry.hide()
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.resize, (_ev, height: unknown) => {
    return quickEntry.resizeHeight(typeof height === 'number' ? height : QUICK_ENTRY_MIN_HEIGHT)
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.openMain, () => {
    quickEntry.openMainWindow()
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.captureScreen, async () => {
    return captureActiveScreenThumbnail()
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.filesListDir, (_ev, dirPath: unknown) => {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
      throw new Error('Directory path is required')
    }
    return localFileIndex.listDirectory(dirPath)
  })

  ipcMain.handle(QUICK_ENTRY_IPC_CHANNELS.filesSearch, (_ev, query: unknown, limit: unknown) => {
    const safeQuery = typeof query === 'string' ? query : ''
    const safeLimit = typeof limit === 'number' ? limit : undefined
    return localFileIndex.searchFiles(safeQuery, safeLimit)
  })

  ipcMain.handle(
    QUICK_ENTRY_IPC_CHANNELS.filesReadPreview,
    (_ev, filePath: unknown, maxBytes: unknown) => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('File path is required')
      }
      const safeMaxBytes = typeof maxBytes === 'number' ? maxBytes : undefined
      return localFileIndex.readFilePreview(filePath, safeMaxBytes)
    },
  )

  return Object.values(QUICK_ENTRY_IPC_CHANNELS)
}
