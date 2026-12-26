import type { MenuItemConstructorOptions } from 'electron'
import {
  DEFAULT_DESKTOP_SHORTCUTS,
  type DesktopLocale,
  type DesktopShortcuts,
  type ShortcutRegistrationResult,
} from '../shared/types'

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
  isRegistered?(accelerator: string): boolean
}

export interface GlobalShortcutManagerOptions {
  onKillSwitch: () => void
  onQuickEntry: () => void
  globalShortcut?: GlobalShortcutLike | null
}

export interface LoginItemAppLike {
  isPackaged: boolean
  setLoginItemSettings(settings: { openAtLogin: boolean }): void
}

export interface AppMenuOptions {
  platform?: NodeJS.Platform
  locale?: DesktopLocale
  appName?: string
  onNewChat: () => void
  onOpenSettings: () => void
  onQuit: () => void
}

const MODIFIER_ALIASES: Record<string, string> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  altgr: 'AltGr',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
}

export function normalizeAccelerator(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parts = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length < 2) return null

  const modifiers: string[] = []
  const keys: string[] = []
  for (const part of parts) {
    const mapped = MODIFIER_ALIASES[part.toLowerCase()]
    if (mapped) {
      if (!modifiers.includes(mapped)) {
        modifiers.push(mapped)
      }
    } else {
      keys.push(part.length === 1 ? part.toUpperCase() : part)
    }
  }

  if (modifiers.length === 0 || keys.length !== 1) {
    return null
  }

  return [...modifiers, keys[0]].join('+')
}

export function sanitizeShortcutsPatch(
  current: DesktopShortcuts,
  patch: unknown,
): DesktopShortcuts {
  if (!patch || typeof patch !== 'object') return { ...current }
  const raw = patch as Record<string, unknown>
  const nextKill =
    typeof raw.killSwitch === 'string' && raw.killSwitch.trim()
      ? raw.killSwitch.trim()
      : current.killSwitch
  const nextQuick =
    typeof raw.quickEntry === 'string' && raw.quickEntry.trim()
      ? raw.quickEntry.trim()
      : current.quickEntry
  return {
    killSwitch: nextKill,
    quickEntry: nextQuick,
  }
}

interface ElectronShortcutModule {
  globalShortcut?: GlobalShortcutLike
  Menu?: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): unknown
    setApplicationMenu(menu: unknown): void
  }
}

function getElectronShortcutModule(): ElectronShortcutModule {
  if (!process.versions?.electron) return {}
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(moduleName) as ElectronShortcutModule
  } catch {
    return {}
  }
}

export class GlobalShortcutManager {
  private readonly api: GlobalShortcutLike | null
  private readonly handlers: Record<keyof DesktopShortcuts, () => void>
  private current: DesktopShortcuts = { ...DEFAULT_DESKTOP_SHORTCUTS }
  private registered: Partial<Record<keyof DesktopShortcuts, string>> = {}
  private errors: Partial<Record<keyof DesktopShortcuts, string>> = {}

  constructor(opts: GlobalShortcutManagerOptions) {
    this.api =
      opts.globalShortcut !== undefined
        ? opts.globalShortcut
        : (getElectronShortcutModule().globalShortcut ?? null)
    this.handlers = {
      killSwitch: opts.onKillSwitch,
      quickEntry: opts.onQuickEntry,
    }
  }

  apply(next: DesktopShortcuts): ShortcutRegistrationResult {
    const previousRegistered: Partial<Record<keyof DesktopShortcuts, string>> = {
      ...this.registered,
    }
    const previousCurrent: DesktopShortcuts = { ...this.current }

    this.unregisterManaged()
    this.current = { ...previousCurrent }
    this.errors = {}

    const normalized: Partial<Record<keyof DesktopShortcuts, string>> = {}
    const keys: Array<keyof DesktopShortcuts> = ['killSwitch', 'quickEntry']

    for (const key of keys) {
      const accel = normalizeAccelerator(next[key])
      if (!accel) {
        this.errors[key] = `Invalid shortcut "${next[key]}". Include at least one modifier key.`
      } else {
        normalized[key] = accel
      }
    }

    if (
      normalized.killSwitch &&
      normalized.quickEntry &&
      normalized.killSwitch.toLowerCase() === normalized.quickEntry.toLowerCase()
    ) {
      this.errors.quickEntry = `Shortcut "${normalized.quickEntry}" conflicts with Emergency Kill Switch.`
      delete normalized.quickEntry
    }

    if (this.api) {
      for (const key of keys) {
        const accel = normalized[key]
        if (accel) {
          try {
            const ok = this.api.register(accel, this.handlers[key])
            if (ok) {
              this.registered[key] = accel
              this.current[key] = accel
              continue
            }
            this.errors[key] =
              `Could not register "${accel}". It may already be in use by another app.`
          } catch (err) {
            this.errors[key] = err instanceof Error ? err.message : `Could not register "${accel}".`
          }
        }
        // Roll back to previous working shortcut for this key if available and non-conflicting.
        let rolledBack = false
        const fallback = previousRegistered[key]
        if (fallback) {
          const otherKey: keyof DesktopShortcuts =
            key === 'killSwitch' ? 'quickEntry' : 'killSwitch'
          const otherAccel = this.registered[otherKey]
          if (!otherAccel || otherAccel.toLowerCase() !== fallback.toLowerCase()) {
            try {
              if (this.api.register(fallback, this.handlers[key])) {
                this.registered[key] = fallback
                this.current[key] = fallback
                rolledBack = true
              }
            } catch {
              // Best-effort rollback.
            }
          }
        }
        if (!rolledBack) {
          delete this.registered[key]
          this.current[key] = ''
        }
      }
    } else {
      for (const key of keys) {
        if (normalized[key]) {
          this.current[key] = normalized[key]!
        }
      }
    }

    return this.getStatus()
  }

  reset(): ShortcutRegistrationResult {
    return this.apply({ ...DEFAULT_DESKTOP_SHORTCUTS })
  }

  getStatus(): ShortcutRegistrationResult {
    return {
      shortcuts: { ...this.current },
      errors: { ...this.errors },
    }
  }

  dispose(): void {
    this.unregisterManaged()
  }

  private unregisterManaged(): void {
    if (!this.api) {
      this.registered = {}
      return
    }
    for (const accel of Object.values(this.registered)) {
      if (!accel) continue
      try {
        this.api.unregister(accel)
      } catch {
        // Ignore unregister errors on shutdown.
      }
    }
    this.registered = {}
  }
}

export function applyLoginItemSettings(
  openAtLogin: boolean,
  appApi: LoginItemAppLike,
  platform: NodeJS.Platform = process.platform,
): { applied: boolean; reason?: string } {
  if (platform !== 'darwin' && platform !== 'win32') {
    return { applied: false, reason: 'unsupported-platform' }
  }
  if (!appApi.isPackaged) {
    return { applied: false, reason: 'unpackaged' }
  }
  try {
    appApi.setLoginItemSettings({ openAtLogin: Boolean(openAtLogin) })
    return { applied: true }
  } catch (err) {
    return {
      applied: false,
      reason: err instanceof Error ? err.message : 'failed',
    }
  }
}

export function buildApplicationMenuTemplate(opts: AppMenuOptions): MenuItemConstructorOptions[] {
  const platform = opts.platform ?? process.platform
  const isMac = platform === 'darwin'
  const isZh = opts.locale === 'zh'
  const appName = opts.appName ?? 'CubePlex'

  const editMenu: MenuItemConstructorOptions = {
    label: isZh ? '编辑' : 'Edit',
    submenu: [
      { role: 'undo', label: isZh ? '撤销' : 'Undo' },
      { role: 'redo', label: isZh ? '重做' : 'Redo' },
      { type: 'separator' },
      { role: 'cut', label: isZh ? '剪切' : 'Cut' },
      { role: 'copy', label: isZh ? '复制' : 'Copy' },
      { role: 'paste', label: isZh ? '粘贴' : 'Paste' },
      ...(isMac ? ([{ role: 'pasteAndMatchStyle' as const }] as MenuItemConstructorOptions[]) : []),
      { role: 'delete', label: isZh ? '删除' : 'Delete' },
      { role: 'selectAll', label: isZh ? '全选' : 'Select All' },
    ],
  }

  const viewMenu: MenuItemConstructorOptions = {
    label: isZh ? '视图' : 'View',
    submenu: [
      { role: 'reload', label: isZh ? '重新加载' : 'Reload' },
      { role: 'forceReload', label: isZh ? '强制重新加载' : 'Force Reload' },
      { role: 'toggleDevTools', label: isZh ? '开发者工具' : 'Toggle Developer Tools' },
      { type: 'separator' },
      { role: 'resetZoom', label: isZh ? '实际大小' : 'Actual Size' },
      { role: 'zoomIn', label: isZh ? '放大' : 'Zoom In' },
      { role: 'zoomOut', label: isZh ? '缩小' : 'Zoom Out' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: isZh ? '切换全屏' : 'Toggle Full Screen' },
    ],
  }

  const windowMenu: MenuItemConstructorOptions = {
    label: isZh ? '窗口' : 'Window',
    submenu: isMac
      ? [
          { role: 'minimize', label: isZh ? '最小化' : 'Minimize' },
          { role: 'zoom', label: isZh ? '缩放' : 'Zoom' },
          { type: 'separator' },
          { role: 'front', label: isZh ? '前置全部窗口' : 'Bring All to Front' },
        ]
      : [
          { role: 'minimize', label: isZh ? '最小化' : 'Minimize' },
          { role: 'close', label: isZh ? '关闭窗口' : 'Close' },
        ],
  }

  if (isMac) {
    return [
      {
        label: appName,
        submenu: [
          { role: 'about', label: isZh ? `关于 ${appName}` : `About ${appName}` },
          { type: 'separator' },
          {
            label: isZh ? '设置…' : 'Settings…',
            accelerator: 'CommandOrControl+,',
            click: opts.onOpenSettings,
          },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide', label: isZh ? `隐藏 ${appName}` : `Hide ${appName}` },
          { role: 'hideOthers', label: isZh ? '隐藏其他' : 'Hide Others' },
          { role: 'unhide', label: isZh ? '全部显示' : 'Show All' },
          { type: 'separator' },
          {
            label: isZh ? `退出 ${appName}` : `Quit ${appName}`,
            accelerator: 'CommandOrControl+Q',
            click: opts.onQuit,
          },
        ],
      },
      {
        label: isZh ? '文件' : 'File',
        submenu: [
          {
            label: isZh ? '新对话' : 'New Chat',
            accelerator: 'CommandOrControl+N',
            click: opts.onNewChat,
          },
          { type: 'separator' },
          { role: 'close', label: isZh ? '关闭窗口' : 'Close Window' },
        ],
      },
      editMenu,
      viewMenu,
      windowMenu,
    ]
  }

  return [
    {
      label: appName,
      submenu: [
        {
          label: isZh ? '新对话' : 'New Chat',
          accelerator: 'CommandOrControl+N',
          click: opts.onNewChat,
        },
        {
          label: isZh ? '设置…' : 'Settings…',
          accelerator: 'CommandOrControl+,',
          click: opts.onOpenSettings,
        },
        { type: 'separator' },
        {
          label: isZh ? '退出' : 'Quit',
          accelerator: 'CommandOrControl+Q',
          click: opts.onQuit,
        },
      ],
    },
    editMenu,
    viewMenu,
    windowMenu,
  ]
}

export function installApplicationMenu(opts: AppMenuOptions): void {
  const electron = getElectronShortcutModule()
  if (!electron.Menu) return
  const template = buildApplicationMenuTemplate(opts)
  const menu = electron.Menu.buildFromTemplate(template)
  electron.Menu.setApplicationMenu(menu)
}
