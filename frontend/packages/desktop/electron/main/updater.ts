import fs from 'node:fs'
import path from 'node:path'

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up_to_date'
  | 'error'
  | 'unsupported'

export interface UpdateStateSnapshot {
  status: UpdateStatus
  currentVersion: string
  availableVersion?: string
  progress?: number
  error?: string
  deferredForActiveRun?: boolean
  lastCheckedAt?: string
}

export interface AutoUpdaterLike {
  autoDownload?: boolean
  autoInstallOnAppQuit?: boolean
  checkForUpdates(): Promise<{ updateInfo?: { version?: string } } | null>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface DesktopUpdateManagerOptions {
  currentVersion: string
  /** Defaults to false when Electron app.isPackaged is unavailable. */
  isPackaged?: boolean
  /** Override detection of packaged app-update.yml (for testing). */
  hasUpdateConfig?: boolean
  /** Explicit autoUpdater instance (primarily for testing). Pass null to force unsupported. */
  autoUpdater?: AutoUpdaterLike | null
  /** Custom loader for electron-updater (for testing). */
  loadAutoUpdater?: () => AutoUpdaterLike | null
  onStateChanged?: (state: UpdateStateSnapshot) => void
}

function detectUpdateConfigPresent(): boolean {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (!resourcesPath) return false
  try {
    return fs.existsSync(path.join(resourcesPath, 'app-update.yml'))
  } catch {
    return false
  }
}

function isMissingUpdateConfigError(message: string): boolean {
  return /ENOENT/i.test(message) && /app-update\.yml/i.test(message)
}

function detectElectronPackaged(): boolean {
  if (!process.versions?.electron) return false
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require(moduleName) as { app?: { isPackaged?: boolean } }
    return Boolean(electron.app?.isPackaged)
  } catch {
    return false
  }
}

function defaultLoadAutoUpdater(): AutoUpdaterLike | null {
  if (!process.versions?.electron) return null
  try {
    const moduleName = 'electron-updater'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(moduleName) as { autoUpdater?: AutoUpdaterLike }
    return mod?.autoUpdater ?? null
  } catch {
    return null
  }
}

export class DesktopUpdateManager {
  private readonly isPackaged: boolean
  private readonly updater: AutoUpdaterLike | null
  private readonly listeners = new Set<(state: UpdateStateSnapshot) => void>()
  private readonly boundHandlers: Array<{ event: string; handler: (...args: unknown[]) => void }> =
    []
  private state: UpdateStateSnapshot

  constructor(opts: DesktopUpdateManagerOptions) {
    this.isPackaged = opts.isPackaged ?? detectElectronPackaged()
    if (opts.onStateChanged) {
      this.listeners.add(opts.onStateChanged)
    }

    if (opts.autoUpdater !== undefined) {
      this.updater = opts.autoUpdater
    } else if (this.isPackaged && (opts.hasUpdateConfig ?? detectUpdateConfigPresent())) {
      const loader = opts.loadAutoUpdater ?? defaultLoadAutoUpdater
      this.updater = loader()
    } else {
      this.updater = null
    }

    this.state = {
      status: this.updater ? 'idle' : 'unsupported',
      currentVersion: opts.currentVersion,
      deferredForActiveRun: false,
    }

    if (this.updater) {
      this.updater.autoDownload = false
      this.updater.autoInstallOnAppQuit = false
      this.attachUpdaterEvents(this.updater)
    }
  }

  private attachUpdaterEvents(updater: AutoUpdaterLike): void {
    const bind = (event: string, handler: (...args: unknown[]) => void) => {
      updater.on?.(event, handler)
      this.boundHandlers.push({ event, handler })
    }

    bind('checking-for-update', () => {
      this.setState({
        status: 'checking',
        error: undefined,
      })
    })

    bind('update-available', (info: unknown) => {
      const version =
        info && typeof info === 'object' && 'version' in info && typeof info.version === 'string'
          ? info.version
          : undefined
      this.setState({
        status: 'available',
        availableVersion: version,
        error: undefined,
        lastCheckedAt: new Date().toISOString(),
      })
    })

    bind('update-not-available', () => {
      this.setState({
        status: 'up_to_date',
        availableVersion: undefined,
        progress: undefined,
        error: undefined,
        lastCheckedAt: new Date().toISOString(),
      })
    })

    bind('download-progress', (progressObj: unknown) => {
      const percent =
        progressObj &&
        typeof progressObj === 'object' &&
        'percent' in progressObj &&
        typeof progressObj.percent === 'number'
          ? Math.max(0, Math.min(100, Math.round(progressObj.percent)))
          : undefined
      this.setState({
        status: 'downloading',
        progress: percent ?? this.state.progress ?? 0,
      })
    })

    bind('update-downloaded', (info: unknown) => {
      const version =
        info && typeof info === 'object' && 'version' in info && typeof info.version === 'string'
          ? info.version
          : this.state.availableVersion
      this.setState({
        status: 'downloaded',
        availableVersion: version,
        progress: 100,
        error: undefined,
      })
    })

    bind('error', (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err ?? 'Update error')
      if (isMissingUpdateConfigError(message)) {
        this.setState({
          status: 'unsupported',
          error: undefined,
        })
        return
      }
      this.setState({
        status: 'error',
        error: message,
      })
    })
  }

  private setState(patch: Partial<UpdateStateSnapshot>): void {
    this.state = {
      ...this.state,
      ...patch,
    }
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }

  getState(): UpdateStateSnapshot {
    return { ...this.state }
  }

  subscribe(listener: (state: UpdateStateSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async checkForUpdates(): Promise<UpdateStateSnapshot> {
    if (!this.updater) {
      this.setState({
        status: 'unsupported',
        error: undefined,
        lastCheckedAt: new Date().toISOString(),
      })
      return this.getState()
    }

    this.setState({
      status: 'checking',
      error: undefined,
    })

    try {
      const result = await this.updater.checkForUpdates()
      if (this.getState().status === 'checking') {
        const nextVersion = result?.updateInfo?.version
        if (nextVersion && nextVersion !== this.state.currentVersion) {
          this.setState({
            status: 'available',
            availableVersion: nextVersion,
            lastCheckedAt: new Date().toISOString(),
          })
        } else {
          this.setState({
            status: 'up_to_date',
            availableVersion: undefined,
            lastCheckedAt: new Date().toISOString(),
          })
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (isMissingUpdateConfigError(message)) {
        this.setState({
          status: 'unsupported',
          error: undefined,
          lastCheckedAt: new Date().toISOString(),
        })
      } else {
        this.setState({
          status: 'error',
          error: message,
          lastCheckedAt: new Date().toISOString(),
        })
      }
    }

    return this.getState()
  }

  async downloadUpdate(): Promise<UpdateStateSnapshot> {
    if (!this.updater) {
      this.setState({ status: 'unsupported' })
      return this.getState()
    }

    if (this.state.status !== 'available' && this.state.status !== 'error') {
      return this.getState()
    }

    this.setState({
      status: 'downloading',
      progress: 0,
      error: undefined,
    })

    try {
      await this.updater.downloadUpdate()
      if (this.getState().status === 'downloading') {
        this.setState({
          status: 'downloaded',
          progress: 100,
        })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.setState({
        status: 'error',
        error: message,
      })
    }

    return this.getState()
  }

  quitAndInstall(opts: { hasActiveRuns: boolean }): { installed: boolean; deferred: boolean } {
    if (!this.updater || this.state.status !== 'downloaded') {
      return { installed: false, deferred: false }
    }

    if (opts.hasActiveRuns) {
      this.setState({ deferredForActiveRun: true })
      return { installed: false, deferred: true }
    }

    this.setState({ deferredForActiveRun: false })
    this.updater.quitAndInstall(false, true)
    return { installed: true, deferred: false }
  }

  notifyActiveRunsIdle(): boolean {
    if (this.state.status === 'downloaded' && this.state.deferredForActiveRun) {
      const res = this.quitAndInstall({ hasActiveRuns: false })
      return res.installed
    }
    return false
  }

  dispose(): void {
    if (this.updater?.removeListener) {
      for (const { event, handler } of this.boundHandlers) {
        this.updater.removeListener(event, handler)
      }
    }
    this.boundHandlers.length = 0
    this.listeners.clear()
  }
}
