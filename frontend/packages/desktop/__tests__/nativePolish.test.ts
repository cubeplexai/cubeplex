import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalApprovalManager } from '../electron/main/localApprovalManager'
import { DesktopNotificationService, type NotificationLike } from '../electron/main/notifications'
import { PowerBlockerManager, type PowerSaveBlockerLike } from '../electron/main/powerBlocker'
import {
  applyLoginItemSettings,
  buildApplicationMenuTemplate,
  GlobalShortcutManager,
  normalizeAccelerator,
  type GlobalShortcutLike,
} from '../electron/main/shortcutManager'
import {
  buildTrayMenuTemplate,
  buildTrayTooltip,
  createTrayIcon,
  TrayManager,
  type NativeImageFactoryLike,
  type NativeImageLike,
  type TrayLike,
} from '../electron/main/trayManager'
import {
  clampWindowStateToDisplays,
  WindowStateStore,
  type DisplayRect,
  type TrackableWindowLike,
} from '../electron/main/windowState'
import { DEFAULT_DESKTOP_SHORTCUTS } from '../electron/shared/types'
import {
  formatAcceleratorTokens,
  keyboardEventToAccelerator,
} from '../renderer/src/components/SettingsAdvancedTabs'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-native-polish-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('WindowStateStore & display clamping', () => {
  const primary: DisplayRect = { x: 0, y: 0, width: 1440, height: 900 }
  const secondary: DisplayRect = { x: 1440, y: 0, width: 1920, height: 1080 }

  it('persists and restores window bounds and maximized state', () => {
    const dataDir = makeTempDir()
    const store = new WindowStateStore({
      dataDir,
      getDisplays: () => [primary, secondary],
      getPrimaryWorkArea: () => primary,
    })

    store.save({ x: 1500, y: 80, width: 1200, height: 760, isMaximized: true })
    const loaded = store.load()
    expect(loaded).toEqual({
      x: 1500,
      y: 80,
      width: 1200,
      height: 760,
      isMaximized: true,
    })
  })

  it('clamps off-screen window from disconnected monitor onto primary display', () => {
    const clamped = clampWindowStateToDisplays(
      { x: 3800, y: 200, width: 1200, height: 800, isMaximized: false },
      [primary],
      primary,
    )
    expect(clamped.x).toBe(120)
    expect(clamped.y).toBe(50)
    expect(clamped.width).toBe(1200)
    expect(clamped.height).toBe(800)
  })

  it('clamps partially off-screen and oversized bounds safely within display workArea', () => {
    const clamped = clampWindowStateToDisplays(
      { x: 1000, y: 500, width: 1600, height: 1000, isMaximized: false },
      [primary],
      primary,
    )
    expect(clamped.x).toBe(0)
    expect(clamped.y).toBe(0)
    expect(clamped.width).toBe(1440)
    expect(clamped.height).toBe(900)
  })

  it('tracks maximize and close events while preserving last normal bounds', () => {
    const dataDir = makeTempDir()
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    let maximized = false
    let bounds = { x: 100, y: 120, width: 1100, height: 720 }

    const fakeWin: TrackableWindowLike = {
      isDestroyed: () => false,
      isMaximized: () => maximized,
      isMinimized: () => false,
      getBounds: () => bounds,
      getNormalBounds: () => ({ x: 100, y: 120, width: 1100, height: 720 }),
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return fakeWin
      },
      removeListener(event, listener) {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((fn) => fn !== listener),
        )
        return fakeWin
      },
    }

    const store = new WindowStateStore({
      dataDir,
      saveDebounceMs: 10,
      getDisplays: () => [primary],
      getPrimaryWorkArea: () => primary,
    })
    const stop = store.track(fakeWin)

    maximized = true
    bounds = { x: 0, y: 0, width: 1440, height: 900 }
    for (const fn of listeners.get('maximize') ?? []) fn()

    const loaded = store.load()
    expect(loaded).toEqual({
      x: 100,
      y: 120,
      width: 1100,
      height: 720,
      isMaximized: true,
    })

    stop()
  })

  it('falls back to defaults when window-state.json is corrupt', () => {
    const dataDir = makeTempDir()
    fs.writeFileSync(path.join(dataDir, 'window-state.json'), '{not-json')
    const store = new WindowStateStore({
      dataDir,
      getDisplays: () => [primary],
      getPrimaryWorkArea: () => primary,
    })
    expect(store.load()).toEqual({
      width: 1280,
      height: 820,
      isMaximized: false,
    })
  })
})

describe('PowerBlockerManager', () => {
  function createFakePowerSaveBlocker() {
    let nextId = 1
    const activeIds = new Set<number>()
    const start = vi.fn((_type: 'prevent-app-suspension' | 'prevent-display-sleep') => {
      const id = nextId++
      activeIds.add(id)
      return id
    })
    const stop = vi.fn((id: number) => {
      activeIds.delete(id)
    })
    const isStarted = vi.fn((id: number) => activeIds.has(id))
    const api: PowerSaveBlockerLike = { start, stop, isStarted }
    return { api, start, stop, isStarted }
  }

  it('starts prevent-app-suspension during RPC or active runs and releases only when idle', () => {
    const fake = createFakePowerSaveBlocker()
    const mgr = new PowerBlockerManager({ powerSaveBlocker: fake.api })

    expect(mgr.isBlocking()).toBe(false)

    mgr.setRpcInFlightCount(2)
    expect(fake.start).toHaveBeenCalledTimes(1)
    expect(fake.start).toHaveBeenCalledWith('prevent-app-suspension')
    expect(mgr.isBlocking()).toBe(true)

    // Overlapping active run must not start a duplicate blocker.
    mgr.setActiveRun(true)
    expect(fake.start).toHaveBeenCalledTimes(1)

    // RPC finishes, but active run is still in progress -> stay blocking.
    mgr.setRpcInFlightCount(0)
    expect(fake.stop).not.toHaveBeenCalled()
    expect(mgr.isBlocking()).toBe(true)

    // Active run finishes -> release blocker.
    mgr.setActiveRun(false)
    expect(fake.stop).toHaveBeenCalledTimes(1)
    expect(mgr.isBlocking()).toBe(false)
  })

  it('releases active blocker on dispose (quit)', () => {
    const fake = createFakePowerSaveBlocker()
    const mgr = new PowerBlockerManager({ powerSaveBlocker: fake.api })
    mgr.setRpcInFlightCount(1)
    expect(mgr.isBlocking()).toBe(true)

    mgr.dispose()
    expect(fake.stop).toHaveBeenCalledTimes(1)
    expect(mgr.isBlocking()).toBe(false)

    // No-op after dispose
    mgr.setRpcInFlightCount(3)
    expect(fake.start).toHaveBeenCalledTimes(1)
  })
})

describe('TrayManager', () => {
  function createFakeImageFactory() {
    const setTemplateImage = vi.fn()
    const resized: NativeImageLike = {
      isEmpty: () => false,
      resize: () => resized,
      setTemplateImage,
    }
    const resize = vi.fn(() => resized)
    const base: NativeImageLike = {
      isEmpty: () => false,
      resize,
      setTemplateImage,
    }
    const factory: NativeImageFactoryLike = {
      createFromPath: vi.fn(() => base),
      createEmpty: vi.fn(() => ({
        isEmpty: () => true,
        resize: () => base,
        setTemplateImage: vi.fn(),
      })),
    }
    return { factory, resize, setTemplateImage }
  }

  it('uses macOS template image styling on darwin and skips it on win32', () => {
    const dir = makeTempDir()
    const iconPath = path.join(dir, 'icon.png')
    fs.writeFileSync(iconPath, 'fake-png')

    const macImg = createFakeImageFactory()
    createTrayIcon(iconPath, 'darwin', macImg.factory)
    expect(macImg.resize).toHaveBeenCalledWith({ width: 18, height: 18 })
    expect(macImg.setTemplateImage).toHaveBeenCalledWith(true)

    const winImg = createFakeImageFactory()
    createTrayIcon(iconPath, 'win32', winImg.factory)
    expect(winImg.resize).toHaveBeenCalledWith({ width: 16, height: 16 })
    expect(winImg.setTemplateImage).not.toHaveBeenCalled()
  })

  it('builds dynamic tray menu reflecting bridge status, active run, approvals, and kill switch', () => {
    const handlers = {
      onShowWindow: vi.fn(),
      onNewChat: vi.fn(),
      onTriggerKillSwitch: vi.fn(),
      onResumeKillSwitch: vi.fn(),
      onQuit: vi.fn(),
    }

    const menuActive = buildTrayMenuTemplate(
      {
        bridgeStatus: 'connected',
        killSwitchActive: false,
        inFlightRpcCount: 1,
        activeAction: 'shell.exec: npm test',
        pendingApprovalCount: 2,
        locale: 'en',
      },
      handlers,
    )

    expect(menuActive.find((i) => i.id === 'bridge-status')?.label).toBe('Bridge: Connected')
    expect(menuActive.find((i) => i.id === 'active-run')?.label).toContain('shell.exec: npm test')
    const approvalItem = menuActive.find((i) => i.id === 'pending-approvals')
    expect(approvalItem?.label).toContain('Pending Approvals (2)')
    approvalItem?.click?.(undefined as never, undefined as never, undefined as never)
    expect(handlers.onShowWindow).toHaveBeenCalledTimes(1)

    const killItem = menuActive.find((i) => i.id === 'kill-switch-toggle')
    expect(killItem?.label).toBe('Emergency Stop')
    killItem?.click?.(undefined as never, undefined as never, undefined as never)
    expect(handlers.onTriggerKillSwitch).toHaveBeenCalledTimes(1)

    const newChatItem = menuActive.find((i) => i.id === 'new-chat')
    expect(newChatItem?.label).toBe('New Chat')
    newChatItem?.click?.(undefined as never, undefined as never, undefined as never)
    expect(handlers.onNewChat).toHaveBeenCalledTimes(1)

    // When kill switch is active and locale is zh
    const menuPaused = buildTrayMenuTemplate(
      {
        bridgeStatus: 'disconnected',
        killSwitchActive: true,
        inFlightRpcCount: 0,
        activeAction: null,
        pendingApprovalCount: 0,
        locale: 'zh',
      },
      handlers,
    )
    expect(menuPaused.find((i) => i.id === 'bridge-status')?.label).toBe('本地桥接：未连接')
    expect(menuPaused.find((i) => i.id === 'active-run')).toBeUndefined()
    expect(menuPaused.find((i) => i.id === 'pending-approvals')).toBeUndefined()
    const resumeItem = menuPaused.find((i) => i.id === 'kill-switch-toggle')
    expect(resumeItem?.label).toBe('恢复本地访问')
    resumeItem?.click?.(undefined as never, undefined as never, undefined as never)
    expect(handlers.onResumeKillSwitch).toHaveBeenCalledTimes(1)
  })

  it('updates macOS tray title badge and tooltip when pending approvals change', () => {
    const dir = makeTempDir()
    const iconPath = path.join(dir, 'icon.png')
    fs.writeFileSync(iconPath, 'fake-png')
    const img = createFakeImageFactory()

    const setToolTip = vi.fn()
    const setTitle = vi.fn()
    const setContextMenu = vi.fn()
    const destroy = vi.fn()
    const fakeTray: TrayLike = { setToolTip, setTitle, setContextMenu, destroy }

    const manager = new TrayManager({
      iconPath,
      platform: 'darwin',
      nativeImage: img.factory,
      createTray: () => fakeTray,
      buildMenu: (tpl) => tpl,
      handlers: {
        onShowWindow: vi.fn(),
        onNewChat: vi.fn(),
        onTriggerKillSwitch: vi.fn(),
        onResumeKillSwitch: vi.fn(),
        onQuit: vi.fn(),
      },
    })

    expect(setTitle).toHaveBeenLastCalledWith('')
    manager.update({ pendingApprovalCount: 3, bridgeStatus: 'connected' })
    expect(setTitle).toHaveBeenLastCalledWith('3')
    expect(setToolTip).toHaveBeenLastCalledWith('CubePlex Desktop — 3 pending approvals')
    expect(buildTrayTooltip(manager.getState())).toBe('CubePlex Desktop — 3 pending approvals')

    manager.update({ pendingApprovalCount: 0 })
    expect(setTitle).toHaveBeenLastCalledWith('')
    manager.dispose()
    expect(destroy).toHaveBeenCalledTimes(1)
  })
})

describe('Background approval preservation', () => {
  it('keeps local approvals alive while unfocused/hidden, notifies OS, and updates tray badge', async () => {
    const show = vi.fn()
    const focusMainWindow = vi.fn()
    const fakeNotif: NotificationLike = { on: vi.fn(), show, close: vi.fn() }
    const notifier = new DesktopNotificationService({
      isWindowFocused: () => false,
      focusMainWindow,
      createNotification: () => fakeNotif,
    })

    const trayCounts: number[] = []
    const mgr = new LocalApprovalManager({
      onRequest: (req) => {
        trayCounts.push(mgr.listPending().length)
        notifier.notifyLocalApproval(req.summary, req.target)
      },
      onResolved: () => {
        trayCounts.push(mgr.listPending().length)
      },
    })

    const decisionPromise = mgr.request({
      riskLevel: 'L2',
      namespace: 'shell',
      method: 'exec',
      target: '/tmp',
      summary: 'Run build script',
      allowTrustL1: false,
    })

    expect(mgr.listPending()).toHaveLength(1)
    expect(show).toHaveBeenCalledTimes(1)
    expect(trayCounts).toEqual([1])

    const [pending] = mgr.listPending()
    mgr.respond(pending.requestId, 'approve_once')
    await expect(decisionPromise).resolves.toBe('approve_once')
    expect(trayCounts).toEqual([1, 0])
  })

  it('does not deny pending approvals on window hide or hideToTrayOnClose in main/index.ts', () => {
    const mainIndexSrc = fs.readFileSync(
      path.resolve(__dirname, '../electron/main/index.ts'),
      'utf-8',
    )
    expect(mainIndexSrc).not.toMatch(/mainWindow\.on\(\s*'hide'/)
    expect(mainIndexSrc).toMatch(/mainWindow\.webContents\.on\(\s*'render-process-gone'/)
    expect(mainIndexSrc).toMatch(/mainWindow\.on\(\s*'closed'/)
    expect(mainIndexSrc).toMatch(/app\.on\(\s*'before-quit'/)
    expect(mainIndexSrc).toMatch(/did-start-navigation/)
  })
})

describe('GlobalShortcutManager, login item, and Application Menu', () => {
  it('normalizes accelerators and rejects shortcuts without modifiers', () => {
    expect(normalizeAccelerator('CmdOrCtrl+Shift+.')).toBe('CommandOrControl+Shift+.')
    expect(normalizeAccelerator('Option+Space')).toBe('Alt+Space')
    expect(normalizeAccelerator('Space')).toBeNull()
    expect(normalizeAccelerator('')).toBeNull()
  })

  it('registers, rebinds, detects conflicts, reports OS failures, and resets shortcuts', () => {
    const registered = new Map<string, () => void>()
    const blocked = new Set<string>(['Alt+K'])
    const fakeGs: GlobalShortcutLike = {
      register: vi.fn((accel, cb) => {
        if (blocked.has(accel) || registered.has(accel)) return false
        registered.set(accel, cb)
        return true
      }),
      unregister: vi.fn((accel) => {
        registered.delete(accel)
      }),
      isRegistered: (accel) => registered.has(accel),
    }

    const onKillSwitch = vi.fn()
    const onQuickEntry = vi.fn()
    const mgr = new GlobalShortcutManager({
      onKillSwitch,
      onQuickEntry,
      globalShortcut: fakeGs,
    })

    const initial = mgr.apply(DEFAULT_DESKTOP_SHORTCUTS)
    expect(initial.errors).toEqual({})
    expect(registered.has('CommandOrControl+Shift+.')).toBe(true)
    expect(registered.has('Alt+Space')).toBe(true)

    registered.get('Alt+Space')?.()
    expect(onQuickEntry).toHaveBeenCalledTimes(1)

    // Self-conflict
    const conflict = mgr.apply({
      killSwitch: 'Alt+Space',
      quickEntry: 'Alt+Space',
    })
    expect(conflict.errors.quickEntry).toContain('conflicts')

    // OS registration failure
    const osFail = mgr.apply({
      killSwitch: 'CommandOrControl+Shift+.',
      quickEntry: 'Alt+K',
    })
    expect(osFail.errors.quickEntry).toContain('Could not register')

    // Reset restores defaults cleanly
    const reset = mgr.reset()
    expect(reset.errors).toEqual({})
    expect(reset.shortcuts).toEqual(DEFAULT_DESKTOP_SHORTCUTS)

    mgr.dispose()
    expect(registered.size).toBe(0)
  })

  it('guards login item settings when unpackaged and applies safely when packaged', () => {
    const setLoginItemSettings = vi.fn()
    const devRes = applyLoginItemSettings(
      true,
      { isPackaged: false, setLoginItemSettings },
      'darwin',
    )
    expect(devRes).toEqual({ applied: false, reason: 'unpackaged' })
    expect(setLoginItemSettings).not.toHaveBeenCalled()

    const prodRes = applyLoginItemSettings(
      true,
      { isPackaged: true, setLoginItemSettings },
      'darwin',
    )
    expect(prodRes).toEqual({ applied: true })
    expect(setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })

    const errRes = applyLoginItemSettings(
      true,
      {
        isPackaged: true,
        setLoginItemSettings: () => {
          throw new Error('OS denied')
        },
      },
      'win32',
    )
    expect(errRes).toEqual({ applied: false, reason: 'OS denied' })
  })

  it('builds macOS and Windows native application menus with standard items', () => {
    const macMenu = buildApplicationMenuTemplate({
      platform: 'darwin',
      locale: 'en',
      onNewChat: vi.fn(),
      onOpenSettings: vi.fn(),
      onQuit: vi.fn(),
    })
    expect(macMenu.map((m) => m.label)).toEqual(['CubePlex', 'File', 'Edit', 'View', 'Window'])

    const winMenu = buildApplicationMenuTemplate({
      platform: 'win32',
      locale: 'zh',
      onNewChat: vi.fn(),
      onOpenSettings: vi.fn(),
      onQuit: vi.fn(),
    })
    expect(winMenu.map((m) => m.label)).toEqual(['CubePlex', '编辑', '视图', '窗口'])
  })
})

describe('Shortcut recorder UI helpers', () => {
  it('formats Electron accelerators for macOS and Windows', () => {
    expect(formatAcceleratorTokens('CommandOrControl+Shift+.', 'macos')).toEqual(['⌘', '⇧', '.'])
    expect(formatAcceleratorTokens('CommandOrControl+Shift+.', 'windows')).toEqual([
      'Ctrl',
      'Shift',
      '.',
    ])
    expect(formatAcceleratorTokens('Alt+Space', 'macos')).toEqual(['⌥', 'Space'])
    expect(formatAcceleratorTokens('Alt+Space', 'windows')).toEqual(['Alt', 'Space'])
  })

  it('converts keyboard events to Electron accelerators and requires modifiers', () => {
    expect(
      keyboardEventToAccelerator(
        { key: ' ', code: 'Space', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        'macos',
      ),
    ).toBe('Alt+Space')

    expect(
      keyboardEventToAccelerator(
        { key: '.', code: 'Period', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        'macos',
      ),
    ).toBe('CommandOrControl+Shift+.')

    expect(
      keyboardEventToAccelerator(
        { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        'windows',
      ),
    ).toBe('CommandOrControl+Shift+K')

    // Rejects bare key with no modifier
    expect(
      keyboardEventToAccelerator(
        { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        'macos',
      ),
    ).toBeNull()
  })
})
