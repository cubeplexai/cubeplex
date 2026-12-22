export interface PowerSaveBlockerLike {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number
  stop(id: number): void
  isStarted(id: number): boolean
}

export interface PowerBlockerManagerOptions {
  powerSaveBlocker?: PowerSaveBlockerLike | null
}

interface ElectronPowerModule {
  powerSaveBlocker?: PowerSaveBlockerLike
}

function getElectronPowerSaveBlocker(): PowerSaveBlockerLike | null {
  if (!process.versions?.electron) return null
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require(moduleName) as ElectronPowerModule
    return electron.powerSaveBlocker ?? null
  } catch {
    return null
  }
}

export class PowerBlockerManager {
  private readonly api: PowerSaveBlockerLike | null
  private blockerId: number | null = null
  private rpcInFlightCount = 0
  private activeRun = false
  private readonly tokens = new Set<string>()
  private disposed = false

  constructor(opts: PowerBlockerManagerOptions = {}) {
    this.api =
      opts.powerSaveBlocker !== undefined ? opts.powerSaveBlocker : getElectronPowerSaveBlocker()
  }

  setRpcInFlightCount(count: number): void {
    if (this.disposed) return
    this.rpcInFlightCount = Math.max(0, Math.floor(count))
    this.reconcile()
  }

  setActiveRun(active: boolean): void {
    if (this.disposed) return
    this.activeRun = Boolean(active)
    this.reconcile()
  }

  acquire(token: string): void {
    if (this.disposed || !token) return
    this.tokens.add(token)
    this.reconcile()
  }

  release(token: string): void {
    if (this.disposed) return
    this.tokens.delete(token)
    this.reconcile()
  }

  isBlocking(): boolean {
    if (this.blockerId === null) return false
    if (!this.api) return false
    try {
      return this.api.isStarted(this.blockerId)
    } catch {
      return false
    }
  }

  getBlockerId(): number | null {
    return this.blockerId
  }

  dispose(): void {
    this.disposed = true
    this.rpcInFlightCount = 0
    this.activeRun = false
    this.tokens.clear()
    this.stopBlocker()
  }

  private shouldBlock(): boolean {
    return this.rpcInFlightCount > 0 || this.activeRun || this.tokens.size > 0
  }

  private reconcile(): void {
    if (this.shouldBlock()) {
      this.startBlocker()
    } else {
      this.stopBlocker()
    }
  }

  private startBlocker(): void {
    if (this.blockerId !== null || !this.api) return
    try {
      this.blockerId = this.api.start('prevent-app-suspension')
    } catch {
      this.blockerId = null
    }
  }

  private stopBlocker(): void {
    if (this.blockerId === null || !this.api) {
      this.blockerId = null
      return
    }
    const id = this.blockerId
    this.blockerId = null
    try {
      if (this.api.isStarted(id)) {
        this.api.stop(id)
      }
    } catch {
      // Ignore shutdown errors when OS blocker is already released.
    }
  }
}
