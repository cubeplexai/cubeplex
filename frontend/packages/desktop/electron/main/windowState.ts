import fs from 'node:fs'
import path from 'node:path'

export interface DisplayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PersistedWindowState {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized: boolean
}

export interface TrackableWindowLike {
  isDestroyed(): boolean
  isMaximized(): boolean
  isMinimized?(): boolean
  getBounds(): { x: number; y: number; width: number; height: number }
  getNormalBounds?(): { x: number; y: number; width: number; height: number }
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface WindowStateStoreOptions {
  dataDir: string
  defaultWidth?: number
  defaultHeight?: number
  minWidth?: number
  minHeight?: number
  saveDebounceMs?: number
  getDisplays?: () => DisplayRect[]
  getPrimaryWorkArea?: () => DisplayRect | null
}

const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 820
const DEFAULT_MIN_WIDTH = 960
const DEFAULT_MIN_HEIGHT = 640
const DEFAULT_DEBOUNCE_MS = 250

interface ElectronScreenModule {
  screen?: {
    getAllDisplays(): Array<{ workArea: DisplayRect }>
    getPrimaryDisplay(): { workArea: DisplayRect }
  }
}

function getElectronDisplays(): DisplayRect[] {
  if (!process.versions?.electron) return []
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require(moduleName) as ElectronScreenModule
    return (electron.screen?.getAllDisplays() ?? []).map((d) => d.workArea)
  } catch {
    return []
  }
}

function getElectronPrimaryWorkArea(): DisplayRect | null {
  if (!process.versions?.electron) return null
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require(moduleName) as ElectronScreenModule
    return electron.screen?.getPrimaryDisplay()?.workArea ?? null
  } catch {
    return null
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function intersectionArea(
  a: DisplayRect,
  b: DisplayRect,
): {
  width: number
  height: number
  area: number
} {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  return { width, height, area: width * height }
}

export function clampWindowStateToDisplays(
  state: PersistedWindowState,
  displays: DisplayRect[],
  primary: DisplayRect | null,
  minWidth = DEFAULT_MIN_WIDTH,
  minHeight = DEFAULT_MIN_HEIGHT,
): PersistedWindowState {
  const safeWidth = Math.max(minWidth, Math.round(state.width))
  const safeHeight = Math.max(minHeight, Math.round(state.height))
  const fallback = primary ?? displays[0] ?? null

  if (!fallback) {
    return {
      ...(isFiniteNumber(state.x) ? { x: Math.round(state.x) } : {}),
      ...(isFiniteNumber(state.y) ? { y: Math.round(state.y) } : {}),
      width: safeWidth,
      height: safeHeight,
      isMaximized: Boolean(state.isMaximized),
    }
  }

  const allDisplays = displays.length > 0 ? displays : [fallback]

  if (!isFiniteNumber(state.x) || !isFiniteNumber(state.y)) {
    const width = Math.min(safeWidth, fallback.width)
    const height = Math.min(safeHeight, fallback.height)
    return {
      width,
      height,
      isMaximized: Boolean(state.isMaximized),
    }
  }

  const candidateRect: DisplayRect = {
    x: Math.round(state.x),
    y: Math.round(state.y),
    width: safeWidth,
    height: safeHeight,
  }

  let bestDisplay: DisplayRect | null = null
  let bestArea = 0
  for (const display of allDisplays) {
    const overlap = intersectionArea(candidateRect, display)
    const minVisibleW = Math.min(120, candidateRect.width)
    const minVisibleH = Math.min(80, candidateRect.height)
    if (overlap.width >= minVisibleW && overlap.height >= minVisibleH && overlap.area > bestArea) {
      bestArea = overlap.area
      bestDisplay = display
    }
  }

  if (bestDisplay) {
    const width = Math.min(safeWidth, bestDisplay.width)
    const height = Math.min(safeHeight, bestDisplay.height)
    const maxX = bestDisplay.x + bestDisplay.width - width
    const maxY = bestDisplay.y + bestDisplay.height - height
    const x = Math.min(Math.max(candidateRect.x, bestDisplay.x), maxX)
    const y = Math.min(Math.max(candidateRect.y, bestDisplay.y), maxY)
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      isMaximized: Boolean(state.isMaximized),
    }
  }

  const width = Math.min(safeWidth, fallback.width)
  const height = Math.min(safeHeight, fallback.height)
  const x = Math.round(fallback.x + (fallback.width - width) / 2)
  const y = Math.round(fallback.y + (fallback.height - height) / 2)
  return {
    x,
    y,
    width: Math.round(width),
    height: Math.round(height),
    isMaximized: Boolean(state.isMaximized),
  }
}

export class WindowStateStore {
  private readonly filePath: string
  private readonly dataDir: string
  private readonly defaultWidth: number
  private readonly defaultHeight: number
  private readonly minWidth: number
  private readonly minHeight: number
  private readonly saveDebounceMs: number
  private readonly getDisplays: () => DisplayRect[]
  private readonly getPrimaryWorkArea: () => DisplayRect | null

  constructor(opts: WindowStateStoreOptions) {
    this.dataDir = opts.dataDir
    this.filePath = path.join(opts.dataDir, 'window-state.json')
    this.defaultWidth = opts.defaultWidth ?? DEFAULT_WIDTH
    this.defaultHeight = opts.defaultHeight ?? DEFAULT_HEIGHT
    this.minWidth = opts.minWidth ?? DEFAULT_MIN_WIDTH
    this.minHeight = opts.minHeight ?? DEFAULT_MIN_HEIGHT
    this.saveDebounceMs = opts.saveDebounceMs ?? DEFAULT_DEBOUNCE_MS
    this.getDisplays = opts.getDisplays ?? getElectronDisplays
    this.getPrimaryWorkArea = opts.getPrimaryWorkArea ?? getElectronPrimaryWorkArea
  }

  load(): PersistedWindowState {
    const defaults: PersistedWindowState = {
      width: this.defaultWidth,
      height: this.defaultHeight,
      isMaximized: false,
    }
    let rawState: PersistedWindowState = defaults
    try {
      const content = fs.readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(content) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') {
        rawState = {
          ...(isFiniteNumber(parsed.x) ? { x: parsed.x } : {}),
          ...(isFiniteNumber(parsed.y) ? { y: parsed.y } : {}),
          width: isFiniteNumber(parsed.width) ? parsed.width : defaults.width,
          height: isFiniteNumber(parsed.height) ? parsed.height : defaults.height,
          isMaximized: typeof parsed.isMaximized === 'boolean' ? parsed.isMaximized : false,
        }
      }
    } catch {
      rawState = defaults
    }

    return clampWindowStateToDisplays(
      rawState,
      this.getDisplays(),
      this.getPrimaryWorkArea(),
      this.minWidth,
      this.minHeight,
    )
  }

  save(state: PersistedWindowState): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      const payload: PersistedWindowState = {
        ...(isFiniteNumber(state.x) ? { x: Math.round(state.x) } : {}),
        ...(isFiniteNumber(state.y) ? { y: Math.round(state.y) } : {}),
        width: Math.max(this.minWidth, Math.round(state.width)),
        height: Math.max(this.minHeight, Math.round(state.height)),
        isMaximized: Boolean(state.isMaximized),
      }
      fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), { mode: 0o600 })
    } catch {
      // Best-effort persistence; never crash window lifecycle on disk write errors.
    }
  }

  track(win: TrackableWindowLike): () => void {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let lastNormalBounds: { x: number; y: number; width: number; height: number } | null = null

    const captureState = (): PersistedWindowState | null => {
      if (win.isDestroyed()) return null
      const isMaximized = win.isMaximized()
      const isMinimized = win.isMinimized?.() ?? false
      if (!isMaximized && !isMinimized) {
        const bounds = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
        lastNormalBounds = { ...bounds }
      }
      const refBounds =
        lastNormalBounds ?? (win.getNormalBounds ? win.getNormalBounds() : win.getBounds())
      return {
        x: refBounds.x,
        y: refBounds.y,
        width: refBounds.width,
        height: refBounds.height,
        isMaximized,
      }
    }

    const flushSave = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      const state = captureState()
      if (state) {
        this.save(state)
      }
    }

    const scheduleSave = () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        const state = captureState()
        if (state) {
          this.save(state)
        }
      }, this.saveDebounceMs)
    }

    win.on('resize', scheduleSave)
    win.on('move', scheduleSave)
    win.on('maximize', flushSave)
    win.on('unmaximize', flushSave)
    win.on('close', flushSave)

    return () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      win.removeListener?.('resize', scheduleSave)
      win.removeListener?.('move', scheduleSave)
      win.removeListener?.('maximize', flushSave)
      win.removeListener?.('unmaximize', flushSave)
      win.removeListener?.('close', flushSave)
    }
  }
}
