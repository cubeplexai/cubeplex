import type { NotificationConstructorOptions } from 'electron'

export type DesktopNotificationKind =
  'ask_user' | 'sandbox_confirm' | 'local_approval' | 'run_completed' | 'run_failed'

export interface ShouldSendDesktopNotificationInput {
  windowFocused: boolean
  notificationsEnabled: boolean
  kind: DesktopNotificationKind
}

export interface DesktopNotificationPayload {
  kind: DesktopNotificationKind
  title: string
  body: string
  silent?: boolean
}

export interface NotificationLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  show(): void
  close?(): void
}

export interface DesktopNotificationServiceOptions {
  isWindowFocused: () => boolean
  focusMainWindow: () => void
  notificationsEnabled?: boolean
  isEnabled?: () => boolean
  /** Optional notification factory for testing or custom environments. */
  createNotification?: (opts: NotificationConstructorOptions) => NotificationLike | null
}

const NOTIFIABLE_KINDS = new Set<DesktopNotificationKind>([
  'ask_user',
  'sandbox_confirm',
  'local_approval',
  'run_completed',
  'run_failed',
])

export function shouldSendDesktopNotification(input: ShouldSendDesktopNotificationInput): boolean {
  if (!input.notificationsEnabled) return false
  if (input.windowFocused) return false
  return NOTIFIABLE_KINDS.has(input.kind)
}

interface ElectronNotificationModule {
  Notification?: {
    isSupported(): boolean
    new (options?: NotificationConstructorOptions): NotificationLike
  }
}

function createElectronNotification(
  options: NotificationConstructorOptions,
): NotificationLike | null {
  if (!process.versions?.electron) return null
  try {
    const moduleName = 'electron'
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require(moduleName) as ElectronNotificationModule
    if (!electron.Notification || !electron.Notification.isSupported()) {
      return null
    }
    return new electron.Notification(options)
  } catch {
    return null
  }
}

export class DesktopNotificationService {
  private readonly isWindowFocused: () => boolean
  private readonly focusMainWindow: () => void
  private readonly isEnabledFn?: () => boolean
  private readonly createNotificationFn: (
    opts: NotificationConstructorOptions,
  ) => NotificationLike | null
  private enabled: boolean
  private readonly active = new Set<NotificationLike>()

  constructor(opts: DesktopNotificationServiceOptions) {
    this.isWindowFocused = opts.isWindowFocused
    this.focusMainWindow = opts.focusMainWindow
    this.enabled = opts.notificationsEnabled ?? true
    this.isEnabledFn = opts.isEnabled
    this.createNotificationFn = opts.createNotification ?? createElectronNotification
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  isEnabled(): boolean {
    if (this.isEnabledFn) {
      return this.isEnabledFn()
    }
    return this.enabled
  }

  notify(payload: DesktopNotificationPayload): boolean {
    let windowFocused = false
    try {
      windowFocused = this.isWindowFocused()
    } catch {
      windowFocused = false
    }

    if (
      !shouldSendDesktopNotification({
        windowFocused,
        notificationsEnabled: this.isEnabled(),
        kind: payload.kind,
      })
    ) {
      return false
    }

    const notification = this.createNotificationFn({
      title: payload.title,
      body: payload.body,
      silent: payload.silent,
    })
    if (!notification) {
      return false
    }

    this.active.add(notification)
    notification.on('click', () => {
      this.active.delete(notification)
      this.focusMainWindow()
    })
    notification.on('close', () => {
      this.active.delete(notification)
    })

    try {
      notification.show()
      return true
    } catch {
      this.active.delete(notification)
      return false
    }
  }

  notifyHitlApproval(kind: 'ask_user' | 'sandbox_confirm', summary: string): boolean {
    const title =
      kind === 'sandbox_confirm'
        ? 'CubePlex — Command Approval Required'
        : 'CubePlex — Input Needed'
    return this.notify({
      kind,
      title,
      body: summary.trim() || 'An agent run is waiting for your response.',
    })
  }

  notifyLocalApproval(summary: string, target?: string): boolean {
    const detail = target ? `${summary} (${target})` : summary
    return this.notify({
      kind: 'local_approval',
      title: 'CubePlex — Local Action Approval',
      body: detail.trim() || 'A local action requires your approval.',
    })
  }

  notifyRunCompleted(summary?: string): boolean {
    return this.notify({
      kind: 'run_completed',
      title: 'CubePlex — Task Completed',
      body: summary?.trim() || 'Your background agent run has finished.',
    })
  }

  dispose(): void {
    for (const item of this.active) {
      try {
        item.close?.()
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.active.clear()
  }
}
