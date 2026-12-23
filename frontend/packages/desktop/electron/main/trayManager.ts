import fs from 'node:fs'
import type { MenuItemConstructorOptions } from 'electron'
import type { BridgeStatus, DesktopLocale } from '../shared/types'

export interface TrayState {
  bridgeStatus: BridgeStatus
  killSwitchActive: boolean
  inFlightRpcCount: number
  activeAction: string | null
  pendingApprovalCount: number
  locale: DesktopLocale
}

export interface TrayActionHandlers {
  onShowWindow: () => void
  onNewChat: () => void
  onTriggerKillSwitch: () => void
  onResumeKillSwitch: () => void
  onQuit: () => void
}

export interface NativeImageLike {
  isEmpty(): boolean
  resize(opts: { width: number; height: number }): NativeImageLike
  setTemplateImage(option: boolean): void
}

export interface NativeImageFactoryLike {
  createFromPath(filePath: string): NativeImageLike
  createEmpty(): NativeImageLike
}

export interface TrayLike {
  setToolTip(toolTip: string): void
  setTitle?(title: string): void
  setContextMenu(menu: unknown): void
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  destroy(): void
}

export interface TrayManagerOptions {
  iconPath: string
  platform?: NodeJS.Platform
  initialState?: Partial<TrayState>
  handlers: TrayActionHandlers
  createTray?: (image: NativeImageLike) => TrayLike
  buildMenu?: (template: MenuItemConstructorOptions[]) => unknown
  nativeImage?: NativeImageFactoryLike
}

const DEFAULT_TRAY_STATE: TrayState = {
  bridgeStatus: 'disconnected',
  killSwitchActive: false,
  inFlightRpcCount: 0,
  activeAction: null,
  pendingApprovalCount: 0,
  locale: 'en',
}

function truncateAction(text: string, maxLen = 44): string {
  const clean = text.trim().replace(/\s+/g, ' ')
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

export function createTrayIcon(
  iconPath: string,
  platform: NodeJS.Platform,
  nativeImageApi: NativeImageFactoryLike,
): NativeImageLike {
  const image = fs.existsSync(iconPath)
    ? nativeImageApi.createFromPath(iconPath)
    : nativeImageApi.createEmpty()
  if (image.isEmpty()) {
    return image
  }
  if (platform === 'darwin' && iconPath.endsWith('Template.png')) {
    image.setTemplateImage(true)
    return image
  }
  const size = platform === 'darwin' ? 18 : 16
  const resized = image.resize({ width: size, height: size })
  if (platform === 'darwin') {
    resized.setTemplateImage(true)
  }
  return resized
}

export function buildTrayTooltip(state: TrayState): string {
  const isZh = state.locale === 'zh'
  const base = isZh ? 'CubePlex 桌面端' : 'CubePlex Desktop'
  if (state.pendingApprovalCount > 0) {
    return isZh
      ? `${base} — ${state.pendingApprovalCount} 项待审批`
      : `${base} — ${state.pendingApprovalCount} pending approval${
          state.pendingApprovalCount === 1 ? '' : 's'
        }`
  }
  if (state.killSwitchActive) {
    return isZh ? `${base} — 已紧急停止` : `${base} — Emergency Stop Active`
  }
  if (state.inFlightRpcCount > 0) {
    return isZh ? `${base} — 本地任务运行中` : `${base} — Local Action Running`
  }
  const statusText =
    state.bridgeStatus === 'connected'
      ? isZh
        ? '已连接'
        : 'Connected'
      : state.bridgeStatus === 'connecting'
        ? isZh
          ? '连接中'
          : 'Connecting'
        : isZh
          ? '未连接'
          : 'Disconnected'
  return `${base} — ${statusText}`
}

export function buildTrayMenuTemplate(
  state: TrayState,
  handlers: TrayActionHandlers,
): MenuItemConstructorOptions[] {
  const isZh = state.locale === 'zh'

  const statusLabel =
    state.bridgeStatus === 'connected'
      ? isZh
        ? '本地桥接：已连接'
        : 'Bridge: Connected'
      : state.bridgeStatus === 'connecting'
        ? isZh
          ? '本地桥接：连接中…'
          : 'Bridge: Connecting…'
        : isZh
          ? '本地桥接：未连接'
          : 'Bridge: Disconnected'

  const items: MenuItemConstructorOptions[] = [
    {
      id: 'app-header',
      label: isZh ? 'CubePlex 桌面端' : 'CubePlex Desktop',
      enabled: false,
    },
    {
      id: 'bridge-status',
      label: statusLabel,
      enabled: false,
    },
  ]

  if (state.inFlightRpcCount > 0) {
    const runLabel = state.activeAction
      ? isZh
        ? `运行中：${truncateAction(state.activeAction)}`
        : `Running: ${truncateAction(state.activeAction)}`
      : isZh
        ? `本地运行中 (${state.inFlightRpcCount})`
        : `Local Run Active (${state.inFlightRpcCount})`
    items.push({
      id: 'active-run',
      label: runLabel,
      enabled: false,
    })
  }

  if (state.pendingApprovalCount > 0) {
    items.push({
      id: 'pending-approvals',
      label: isZh
        ? `待审批操作 (${state.pendingApprovalCount}) — 点击查看`
        : `Pending Approvals (${state.pendingApprovalCount}) — Review…`,
      click: handlers.onShowWindow,
    })
  }

  items.push({ type: 'separator' })

  if (state.killSwitchActive) {
    items.push({
      id: 'kill-switch-toggle',
      label: isZh ? '恢复本地访问' : 'Resume Local Access',
      click: handlers.onResumeKillSwitch,
    })
  } else {
    items.push({
      id: 'kill-switch-toggle',
      label: isZh ? '紧急停止' : 'Emergency Stop',
      click: handlers.onTriggerKillSwitch,
    })
  }

  items.push(
    { type: 'separator' },
    {
      id: 'new-chat',
      label: isZh ? '新对话' : 'New Chat',
      click: handlers.onNewChat,
    },
    {
      id: 'show-window',
      label: isZh ? '显示 CubePlex 窗口' : 'Show CubePlex',
      click: handlers.onShowWindow,
    },
    { type: 'separator' },
    {
      id: 'quit',
      label: isZh ? '退出 CubePlex' : 'Quit CubePlex',
      click: handlers.onQuit,
    },
  )

  return items
}

interface ElectronTrayModule {
  Tray?: new (image: NativeImageLike) => TrayLike
  Menu?: { buildFromTemplate(template: MenuItemConstructorOptions[]): unknown }
  nativeImage?: NativeImageFactoryLike
}

function getElectronTrayModule(): ElectronTrayModule {
  if (!process.versions?.electron) return {}
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(moduleName) as ElectronTrayModule
  } catch {
    return {}
  }
}

export class TrayManager {
  private readonly platform: NodeJS.Platform
  private readonly handlers: TrayActionHandlers
  private readonly buildMenuFn: (template: MenuItemConstructorOptions[]) => unknown
  private tray: TrayLike | null = null
  private state: TrayState

  constructor(opts: TrayManagerOptions) {
    this.platform = opts.platform ?? process.platform
    this.handlers = opts.handlers
    this.state = { ...DEFAULT_TRAY_STATE, ...opts.initialState }

    const electron = getElectronTrayModule()
    const nativeImageApi = opts.nativeImage ?? electron.nativeImage
    this.buildMenuFn = opts.buildMenu ?? ((tpl) => electron.Menu?.buildFromTemplate(tpl) ?? tpl)

    const image = nativeImageApi
      ? createTrayIcon(opts.iconPath, this.platform, nativeImageApi)
      : null

    if (opts.createTray && image) {
      this.tray = opts.createTray(image)
    } else if (electron.Tray && image) {
      this.tray = new electron.Tray(image)
    }

    if (this.tray && this.platform !== 'darwin') {
      this.tray.on?.('click', () => {
        this.handlers.onShowWindow()
      })
    }

    this.refresh()
  }

  getState(): TrayState {
    return { ...this.state }
  }

  update(patch: Partial<TrayState>): void {
    this.state = {
      ...this.state,
      ...patch,
    }
    this.refresh()
  }

  refresh(): void {
    if (!this.tray) return
    const template = buildTrayMenuTemplate(this.state, this.handlers)
    this.tray.setToolTip(buildTrayTooltip(this.state))
    if (this.platform === 'darwin' && this.tray.setTitle) {
      this.tray.setTitle(
        this.state.pendingApprovalCount > 0 ? String(this.state.pendingApprovalCount) : '',
      )
    }
    this.tray.setContextMenu(this.buildMenuFn(template))
  }

  dispose(): void {
    if (this.tray) {
      try {
        this.tray.destroy()
      } catch {
        // Ignore tray destroy errors during quit.
      }
      this.tray = null
    }
  }
}
