import { describe, expect, it, vi } from 'vitest'
import {
  buildFloatingKillBarDataUrl,
  computeFloatingKillBarBounds,
  FLOATING_KILL_BAR_BOTTOM_MARGIN,
  FLOATING_KILL_BAR_HEIGHT,
  FLOATING_KILL_BAR_STOP_HASH_PREFIX,
  FLOATING_KILL_BAR_WIDTH,
  FloatingKillBarController,
  type FloatingKillBarWindowLike,
} from '../electron/main/floatingKillBar'
import {
  DesktopNotificationService,
  shouldSendDesktopNotification,
  type NotificationLike,
} from '../electron/main/notifications'
import {
  DesktopUpdateManager,
  type AutoUpdaterLike,
  type UpdateStateSnapshot,
} from '../electron/main/updater'

function createFakeNotification(): {
  notification: NotificationLike
  emit: (event: string) => void
  show: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
} {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const show = vi.fn()
  const close = vi.fn()
  const notification: NotificationLike = {
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return notification
    },
    show,
    close,
  }
  return {
    notification,
    show,
    close,
    emit(event: string) {
      for (const fn of listeners.get(event) ?? []) {
        fn()
      }
    },
  }
}

function createFakeAutoUpdater() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const checkForUpdates = vi.fn<AutoUpdaterLike['checkForUpdates']>()
  const downloadUpdate = vi.fn<AutoUpdaterLike['downloadUpdate']>()
  const quitAndInstall = vi.fn<AutoUpdaterLike['quitAndInstall']>()

  const updater: AutoUpdaterLike = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    checkForUpdates,
    downloadUpdate,
    quitAndInstall,
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return updater
    },
    removeListener(event, listener) {
      const list = listeners.get(event) ?? []
      listeners.set(
        event,
        list.filter((fn) => fn !== listener),
      )
      return updater
    },
  }

  return {
    updater,
    checkForUpdates,
    downloadUpdate,
    quitAndInstall,
    emit(event: string, ...args: unknown[]) {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args)
      }
    },
  }
}

describe('shouldSendDesktopNotification', () => {
  it('returns true only when notifications are enabled and window is unfocused', () => {
    expect(
      shouldSendDesktopNotification({
        windowFocused: false,
        notificationsEnabled: true,
        kind: 'ask_user',
      }),
    ).toBe(true)
    expect(
      shouldSendDesktopNotification({
        windowFocused: false,
        notificationsEnabled: true,
        kind: 'sandbox_confirm',
      }),
    ).toBe(true)
    expect(
      shouldSendDesktopNotification({
        windowFocused: false,
        notificationsEnabled: true,
        kind: 'local_approval',
      }),
    ).toBe(true)
    expect(
      shouldSendDesktopNotification({
        windowFocused: false,
        notificationsEnabled: true,
        kind: 'run_completed',
      }),
    ).toBe(true)
  })

  it('returns false when the window is focused or notifications are disabled', () => {
    expect(
      shouldSendDesktopNotification({
        windowFocused: true,
        notificationsEnabled: true,
        kind: 'ask_user',
      }),
    ).toBe(false)
    expect(
      shouldSendDesktopNotification({
        windowFocused: false,
        notificationsEnabled: false,
        kind: 'run_completed',
      }),
    ).toBe(false)
  })
})

describe('DesktopNotificationService', () => {
  it('shows notification when unfocused and focuses main window on click', () => {
    const focusMainWindow = vi.fn()
    const fake = createFakeNotification()
    const service = new DesktopNotificationService({
      isWindowFocused: () => false,
      focusMainWindow,
      createNotification: () => fake.notification,
    })

    const sent = service.notifyHitlApproval('sandbox_confirm', 'Run npm test')
    expect(sent).toBe(true)
    expect(fake.show).toHaveBeenCalledTimes(1)

    fake.emit('click')
    expect(focusMainWindow).toHaveBeenCalledTimes(1)
  })

  it('suppresses notification while main window is focused', () => {
    const focusMainWindow = vi.fn()
    const createNotification = vi.fn()
    const service = new DesktopNotificationService({
      isWindowFocused: () => true,
      focusMainWindow,
      createNotification,
    })

    expect(service.notifyLocalApproval('Write file', '/tmp/a.txt')).toBe(false)
    expect(createNotification).not.toHaveBeenCalled()
  })
})

describe('DesktopUpdateManager', () => {
  it('gracefully reports unsupported in unsigned/dev builds without crashing', async () => {
    const mgr = new DesktopUpdateManager({
      currentVersion: '0.11.0',
      isPackaged: false,
    })

    expect(mgr.getState().status).toBe('unsupported')
    const afterCheck = await mgr.checkForUpdates()
    expect(afterCheck.status).toBe('unsupported')
    expect(afterCheck.currentVersion).toBe('0.11.0')
    expect(mgr.quitAndInstall({ hasActiveRuns: false })).toEqual({
      installed: false,
      deferred: false,
    })
  })

  it('tracks check -> available -> downloading -> downloaded lifecycle and defers install during active runs', async () => {
    const fake = createFakeAutoUpdater()
    const transitions: UpdateStateSnapshot['status'][] = []

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emit('checking-for-update')
      fake.emit('update-available', { version: '0.12.0' })
      return { updateInfo: { version: '0.12.0' } }
    })

    fake.downloadUpdate.mockImplementation(async () => {
      fake.emit('download-progress', { percent: 45 })
      fake.emit('update-downloaded', { version: '0.12.0' })
    })

    const mgr = new DesktopUpdateManager({
      currentVersion: '0.11.0',
      isPackaged: true,
      autoUpdater: fake.updater,
      onStateChanged: (s) => transitions.push(s.status),
    })

    expect(fake.updater.autoDownload).toBe(false)

    const checked = await mgr.checkForUpdates()
    expect(checked.status).toBe('available')
    expect(checked.availableVersion).toBe('0.12.0')

    const downloaded = await mgr.downloadUpdate()
    expect(downloaded.status).toBe('downloaded')
    expect(downloaded.progress).toBe(100)

    // Must defer restart while runs are active
    const deferredResult = mgr.quitAndInstall({ hasActiveRuns: true })
    expect(deferredResult).toEqual({ installed: false, deferred: true })
    expect(mgr.getState().deferredForActiveRun).toBe(true)
    expect(fake.quitAndInstall).not.toHaveBeenCalled()

    // Once runs finish, notifyActiveRunsIdle triggers installation
    expect(mgr.notifyActiveRunsIdle()).toBe(true)
    expect(mgr.getState().deferredForActiveRun).toBe(false)
    expect(fake.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(transitions).toContain('checking')
    expect(transitions).toContain('available')
    expect(transitions).toContain('downloading')
    expect(transitions).toContain('downloaded')

    mgr.dispose()
  })

  it('transitions to up_to_date when no newer version is returned', async () => {
    const fake = createFakeAutoUpdater()
    fake.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.11.0' } })

    const mgr = new DesktopUpdateManager({
      currentVersion: '0.11.0',
      isPackaged: true,
      autoUpdater: fake.updater,
    })

    const state = await mgr.checkForUpdates()
    expect(state.status).toBe('up_to_date')
    expect(state.availableVersion).toBeUndefined()
    mgr.dispose()
  })

  it('captures errors during checkForUpdates cleanly', async () => {
    const fake = createFakeAutoUpdater()
    fake.checkForUpdates.mockRejectedValue(new Error('Network offline'))

    const mgr = new DesktopUpdateManager({
      currentVersion: '0.11.0',
      isPackaged: true,
      autoUpdater: fake.updater,
    })

    const state = await mgr.checkForUpdates()
    expect(state.status).toBe('error')
    expect(state.error).toBe('Network offline')
    mgr.dispose()
  })

  it('falls back to unsupported when packaged app-update.yml is absent', async () => {
    const loadAutoUpdater = vi.fn(() => createFakeAutoUpdater().updater)
    const mgr = new DesktopUpdateManager({
      currentVersion: '0.11.0',
      isPackaged: true,
      hasUpdateConfig: false,
      loadAutoUpdater,
    })

    expect(mgr.getState().status).toBe('unsupported')
    expect(loadAutoUpdater).not.toHaveBeenCalled()
    const state = await mgr.checkForUpdates()
    expect(state.status).toBe('unsupported')
    expect(state.error).toBeUndefined()
    mgr.dispose()
  })
})

describe('FloatingKillBarController', () => {
  it('computes bottom-center bounds and escapes HTML in data URL', () => {
    const bounds = computeFloatingKillBarBounds({ x: 0, y: 0, width: 1440, height: 900 })
    expect(bounds).toEqual({
      x: Math.round((1440 - FLOATING_KILL_BAR_WIDTH) / 2),
      y: 900 - FLOATING_KILL_BAR_HEIGHT - FLOATING_KILL_BAR_BOTTOM_MARGIN,
      width: FLOATING_KILL_BAR_WIDTH,
      height: FLOATING_KILL_BAR_HEIGHT,
    })

    const url = buildFloatingKillBarDataUrl('<script>alert(1)</script>')
    expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true)
    const decoded = decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length))
    expect(decoded).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(decoded).not.toContain('<script>alert(1)</script>')
  })

  it('shows non-focusable pill, triggers onEmergencyStop on stop hash, and hides cleanly', () => {
    const onEmergencyStop = vi.fn()
    const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const showInactive = vi.fn()
    const hide = vi.fn()
    const loadURL = vi.fn()
    const setAlwaysOnTop = vi.fn()

    const fakeWin: FloatingKillBarWindowLike = {
      isDestroyed: () => false,
      isVisible: () => true,
      setBounds: vi.fn(),
      setAlwaysOnTop,
      loadURL,
      showInactive,
      show: vi.fn(),
      hide,
      close: vi.fn(),
      on: vi.fn(),
      webContents: {
        on(event, listener) {
          const list = wcListeners.get(event) ?? []
          list.push(listener)
          wcListeners.set(event, list)
          return fakeWin.webContents
        },
        setWindowOpenHandler: vi.fn(),
      },
    }

    const createWindow = vi.fn(() => fakeWin)
    const controller = new FloatingKillBarController({
      onEmergencyStop,
      createWindow,
      getPrimaryWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    })

    controller.show('Clicking Submit button')
    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(showInactive).toHaveBeenCalledTimes(1)
    expect(setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
    expect(controller.isVisible()).toBe(true)
    expect(controller.getCurrentActionText()).toBe('Clicking Submit button')

    for (const fn of wcListeners.get('did-navigate-in-page') ?? []) {
      fn({}, `data:text/html;charset=utf-8,abc${FLOATING_KILL_BAR_STOP_HASH_PREFIX}-123`)
    }
    expect(onEmergencyStop).toHaveBeenCalledTimes(1)
    expect(hide).toHaveBeenCalledTimes(1)
    expect(controller.isVisible()).toBe(false)
    controller.dispose()
  })

  it('does not crash when Electron BrowserWindow/screen are unavailable', () => {
    const controller = new FloatingKillBarController({ onEmergencyStop: vi.fn() })
    expect(() => controller.show('Running browser step')).not.toThrow()
    expect(() => controller.hide()).not.toThrow()
    expect(() => controller.dispose()).not.toThrow()
  })
})
