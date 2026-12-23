import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron'

export const FLOATING_KILL_BAR_WIDTH = 460
export const FLOATING_KILL_BAR_HEIGHT = 48
export const FLOATING_KILL_BAR_BOTTOM_MARGIN = 24
export const FLOATING_KILL_BAR_STOP_URL = 'cubeplex-kill://stop'
export const FLOATING_KILL_BAR_STOP_HASH_PREFIX = '#emergency-stop'
export const FLOATING_KILL_BAR_DISMISS_HASH_PREFIX = '#dismiss-bar'

export interface FloatingKillBarWindowLike {
  isDestroyed(): boolean
  isVisible(): boolean
  setBounds(bounds: Rectangle): void
  setAlwaysOnTop(flag: boolean, level?: 'floating' | 'screen-saver' | 'normal'): void
  setVisibleOnAllWorkspaces?(
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ): void
  loadURL(url: string): Promise<void> | void
  showInactive?(): void
  show(): void
  hide(): void
  close(): void
  on(event: string, listener: (...args: unknown[]) => void): unknown
  webContents: {
    on(event: string, listener: (...args: unknown[]) => void): unknown
    setWindowOpenHandler?(handler: () => { action: 'deny' }): void
  }
}

export interface FloatingKillBarOptions {
  onEmergencyStop: () => void
  /** Optional window factory for testing or custom Electron environments. */
  createWindow?: (options: BrowserWindowConstructorOptions) => FloatingKillBarWindowLike
  /** Optional display workArea getter for testing. */
  getPrimaryWorkArea?: () => Rectangle | null
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function computeFloatingKillBarBounds(workArea: Rectangle): Rectangle {
  const x = Math.round(workArea.x + (workArea.width - FLOATING_KILL_BAR_WIDTH) / 2)
  const y = Math.round(
    workArea.y + workArea.height - FLOATING_KILL_BAR_HEIGHT - FLOATING_KILL_BAR_BOTTOM_MARGIN,
  )
  return {
    x,
    y,
    width: FLOATING_KILL_BAR_WIDTH,
    height: FLOATING_KILL_BAR_HEIGHT,
  }
}

export function buildFloatingKillBarHtml(actionText: string, locale: 'en' | 'zh' = 'en'): string {
  const defaultLabel = locale === 'zh' ? '本地自动化运行中' : 'Local automation active'
  const stopLabel = locale === 'zh' ? '停止' : 'Stop'
  const dismissTitle = locale === 'zh' ? '暂时隐藏（不中断任务）' : 'Hide bar (keeps running)'
  const dragTitle = locale === 'zh' ? '拖动移动位置' : 'Drag to move'
  const safeText = escapeHtml(
    (typeof actionText === 'string' ? actionText : '').trim() || defaultLabel,
  )
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-user-select: none;
    user-select: none;
  }
  .pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    height: 100%;
    padding: 0 8px 0 12px;
    border-radius: 9999px;
    background: rgba(18, 20, 26, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #f4f4f5;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    -webkit-app-region: drag;
    cursor: grab;
  }
  .left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .grip {
    font-size: 13px;
    line-height: 1;
    color: rgba(244, 244, 245, 0.4);
    flex-shrink: 0;
    letter-spacing: -1px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    background: #ef4444;
    flex-shrink: 0;
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  .label {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    -webkit-app-region: no-drag;
  }
  .dismiss-btn {
    border: none;
    border-radius: 9999px;
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.08);
    color: rgba(244, 244, 245, 0.72);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
    -webkit-app-region: no-drag;
  }
  .dismiss-btn:hover { background: rgba(255, 255, 255, 0.16); color: #ffffff; }
  .stop-btn {
    border: none;
    border-radius: 9999px;
    background: #dc2626;
    color: #ffffff;
    font-size: 12px;
    font-weight: 600;
    padding: 6px 14px;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 120ms ease;
    -webkit-app-region: no-drag;
  }
  .stop-btn:hover { background: #b91c1c; }
  .stop-btn:active { background: #991b1b; }
</style>
</head>
<body>
  <div class="pill" role="status" aria-live="polite" title="${dragTitle}">
    <div class="left">
      <span class="grip" aria-hidden="true">&#8942;&#8942;</span>
      <span class="dot" aria-hidden="true"></span>
      <span class="label" title="${safeText}">${safeText}</span>
    </div>
    <div class="actions">
      <button id="dismiss-btn" class="dismiss-btn" type="button" title="${dismissTitle}" aria-label="${dismissTitle}">&times;</button>
      <button id="stop-btn" class="stop-btn" type="button">${stopLabel}</button>
    </div>
  </div>
  <script>
    document.getElementById('stop-btn').addEventListener('click', function () {
      window.location.hash = '${FLOATING_KILL_BAR_STOP_HASH_PREFIX}-' + Date.now();
    });
    document.getElementById('dismiss-btn').addEventListener('click', function () {
      window.location.hash = '${FLOATING_KILL_BAR_DISMISS_HASH_PREFIX}-' + Date.now();
    });
  </script>
</body>
</html>`
}

export function buildFloatingKillBarDataUrl(
  actionText: string,
  locale: 'en' | 'zh' = 'en',
): string {
  const html = buildFloatingKillBarHtml(actionText, locale)
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

interface ElectronModuleSubset {
  BrowserWindow?: new (options: BrowserWindowConstructorOptions) => BrowserWindow
  screen?: {
    getPrimaryDisplay(): { workArea: Rectangle }
  }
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

export class FloatingKillBarController {
  private readonly onEmergencyStop: () => void
  private readonly createWindowFn?: (
    options: BrowserWindowConstructorOptions,
  ) => FloatingKillBarWindowLike
  private readonly getPrimaryWorkAreaFn?: () => Rectangle | null
  private pillWindow: FloatingKillBarWindowLike | null = null
  private visible = false
  private userDragged = false
  private isProgrammaticMove = false
  private currentActionText: string | null = null

  constructor(opts: FloatingKillBarOptions) {
    this.onEmergencyStop = opts.onEmergencyStop
    this.createWindowFn = opts.createWindow
    this.getPrimaryWorkAreaFn = opts.getPrimaryWorkArea
  }

  private resolvePrimaryWorkArea(): Rectangle | null {
    if (this.getPrimaryWorkAreaFn) {
      try {
        return this.getPrimaryWorkAreaFn()
      } catch {
        return null
      }
    }
    const electron = loadElectronSafely()
    try {
      return electron?.screen?.getPrimaryDisplay().workArea ?? null
    } catch {
      return null
    }
  }

  private ensureWindow(): FloatingKillBarWindowLike | null {
    if (this.pillWindow && !this.pillWindow.isDestroyed()) {
      return this.pillWindow
    }

    const workArea = this.resolvePrimaryWorkArea()
    const bounds = workArea
      ? computeFloatingKillBarBounds(workArea)
      : {
          x: 0,
          y: 0,
          width: FLOATING_KILL_BAR_WIDTH,
          height: FLOATING_KILL_BAR_HEIGHT,
        }

    const options: BrowserWindowConstructorOptions = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    }

    let win: FloatingKillBarWindowLike | null = null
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
      // Non-fatal on platforms/mocks that do not support workspace pinning.
    }

    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))

    win.webContents.on('will-navigate', (event: unknown, targetUrl: unknown) => {
      const ev = event as { preventDefault?: () => void } | null
      ev?.preventDefault?.()
      if (typeof targetUrl === 'string' && targetUrl.startsWith(FLOATING_KILL_BAR_STOP_URL)) {
        this.triggerEmergencyStop()
      }
    })

    win.webContents.on('did-navigate-in-page', (_event: unknown, targetUrl: unknown) => {
      if (typeof targetUrl === 'string' && targetUrl.includes(FLOATING_KILL_BAR_STOP_HASH_PREFIX)) {
        this.triggerEmergencyStop()
      } else if (
        typeof targetUrl === 'string' &&
        targetUrl.includes(FLOATING_KILL_BAR_DISMISS_HASH_PREFIX)
      ) {
        this.hide()
      }
    })

    win.on('moved', () => {
      if (!this.isProgrammaticMove) {
        this.userDragged = true
      }
    })

    win.on('closed', () => {
      this.pillWindow = null
      this.visible = false
      this.userDragged = false
      this.currentActionText = null
    })

    this.pillWindow = win
    return win
  }

  show(actionText: string, locale: 'en' | 'zh' = 'en'): void {
    const defaultLabel = locale === 'zh' ? '本地自动化运行中' : 'Local automation active'
    const normalized = (typeof actionText === 'string' ? actionText : '').trim() || defaultLabel
    this.currentActionText = normalized
    const win = this.ensureWindow()
    if (!win || win.isDestroyed()) return

    if (!this.userDragged) {
      const workArea = this.resolvePrimaryWorkArea()
      if (workArea) {
        try {
          this.isProgrammaticMove = true
          win.setBounds(computeFloatingKillBarBounds(workArea))
        } catch {
          // Ignore positioning errors if display changed mid-call.
        } finally {
          this.isProgrammaticMove = false
        }
      }
    }

    try {
      void win.loadURL(buildFloatingKillBarDataUrl(normalized, locale))
      if (typeof win.showInactive === 'function') {
        win.showInactive()
      } else {
        win.show()
      }
      this.visible = true
    } catch {
      this.visible = false
    }
  }

  hide(): void {
    this.visible = false
    this.currentActionText = null
    if (this.pillWindow && !this.pillWindow.isDestroyed()) {
      try {
        this.pillWindow.hide()
      } catch {
        // Ignore if window already closing.
      }
    }
  }

  triggerEmergencyStop(): void {
    this.hide()
    this.onEmergencyStop()
  }

  isVisible(): boolean {
    return this.visible
  }

  getCurrentActionText(): string | null {
    return this.currentActionText
  }

  dispose(): void {
    this.visible = false
    this.currentActionText = null
    if (this.pillWindow && !this.pillWindow.isDestroyed()) {
      try {
        this.pillWindow.close()
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.pillWindow = null
  }
}
