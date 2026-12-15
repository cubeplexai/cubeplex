import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CornerDownRight,
  Loader2,
  RefreshCw,
  RotateCw,
  WifiOff,
  X,
} from 'lucide-react'
import { CHAT_COLUMN_CLASS } from '@cubeplex/ui'
import type { DesktopLocale } from '@shared/types'
import type {
  FailoverBannerItem,
  PendingSteerItem,
  RetryBannerState,
} from '../lib/streamSteerAndRetry'

const COPY = {
  en: {
    queuedTitle: (n: number) => (n === 1 ? 'Queued follow-up' : `Queued follow-ups (${n})`),
    statusQueued: 'Queued',
    statusSending: 'Sending…',
    statusError: 'Failed',
    cancelSteer: 'Cancel queued message',
    retrySteer: 'Retry sending',
    retrying: (modelRef: string, attempt: number, waitLabel: string) =>
      `Retrying ${modelRef} (attempt ${attempt}${waitLabel})`,
    waitingSuffix: (seconds: string) => `, waiting ${seconds}s`,
    failoverSwitched: (failedRef: string, nextRef: string) =>
      `Switched from ${failedRef} to ${nextRef}`,
    failoverExhausted: (failedRef: string) => `Failover exhausted on ${failedRef}`,
    dismissNotice: 'Dismiss notice',
    disconnectedTitle: 'Connection lost',
    disconnectedDesc: 'The live stream was interrupted.',
    retryConnection: 'Retry',
  },
  zh: {
    queuedTitle: (n: number) => (n === 1 ? '待发送追问' : `待发送追问 (${n})`),
    statusQueued: '排队中',
    statusSending: '发送中…',
    statusError: '发送失败',
    cancelSteer: '取消待发送消息',
    retrySteer: '重试发送',
    retrying: (modelRef: string, attempt: number, waitLabel: string) =>
      `正在重试 ${modelRef}（第 ${attempt} 次${waitLabel}）`,
    waitingSuffix: (seconds: string) => `，等待 ${seconds}s`,
    failoverSwitched: (failedRef: string, nextRef: string) => `已从 ${failedRef} 切换至 ${nextRef}`,
    failoverExhausted: (failedRef: string) => `${failedRef} 故障转移已耗尽`,
    dismissNotice: '关闭提示',
    disconnectedTitle: '连接已断开',
    disconnectedDesc: '实时流连接已中断。',
    retryConnection: '重试',
  },
} as const

function formatWaitSeconds(seconds: number): string {
  if (seconds <= 0) return ''
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
}

export interface PendingSteersBarProps {
  items: PendingSteerItem[]
  onRemove?: (id: string) => void
  onRetry?: (id: string) => void
  locale?: DesktopLocale
}

/**
 * Displays queued streaming steer messages directly above the composer with
 * per-item status and cancel/remove controls.
 */
export function PendingSteersBar({
  items,
  onRemove,
  onRetry,
  locale = 'en',
}: PendingSteersBarProps) {
  if (items.length === 0) return null
  const c = COPY[locale] ?? COPY.en

  return (
    <div
      className={`mb-2 ${CHAT_COLUMN_CLASS}`}
      data-testid="pending-steers-bar"
      aria-live="polite"
    >
      <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <CornerDownRight className="size-3 shrink-0" aria-hidden />
            <span>{c.queuedTitle(items.length)}</span>
          </span>
        </div>
        <ul className="space-y-1.5">
          {items.map((item) => {
            const isSending = item.status === 'sending'
            const isError = item.status === 'error'
            return (
              <li
                key={item.id}
                className="flex items-start justify-between gap-2 rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-foreground" title={item.content}>
                    {item.content}
                  </p>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                    {isSending ? (
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <Loader2 className="size-3 animate-spin" aria-hidden />
                        <span>{c.statusSending}</span>
                      </span>
                    ) : isError ? (
                      <span className="inline-flex items-center gap-1 text-destructive">
                        <AlertTriangle className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">{item.error || c.statusError}</span>
                      </span>
                    ) : (
                      <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                        {c.statusQueued}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {isError && onRetry && (
                    <button
                      type="button"
                      onClick={() => onRetry(item.id)}
                      title={c.retrySteer}
                      aria-label={c.retrySteer}
                      className="grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <RefreshCw className="size-3" />
                    </button>
                  )}
                  {onRemove && (
                    <button
                      type="button"
                      onClick={() => onRemove(item.id)}
                      disabled={isSending}
                      title={c.cancelSteer}
                      aria-label={c.cancelSteer}
                      className="grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

export interface DisconnectedBannerProps {
  message?: string | null
  onRetry?: () => void
  retrying?: boolean
  locale?: DesktopLocale
}

/**
 * Notice shown when the live SSE stream drops unexpectedly, with an optional
 * Retry action to reconnect / resume.
 */
export function DisconnectedBanner({
  message,
  onRetry,
  retrying = false,
  locale = 'en',
}: DisconnectedBannerProps) {
  const c = COPY[locale] ?? COPY.en

  return (
    <div
      className="flex items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
      data-testid="disconnected-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2">
        <WifiOff className="size-3.5 shrink-0 text-amber-500" aria-hidden />
        <div className="min-w-0">
          <span className="font-medium text-foreground">{c.disconnectedTitle}</span>
          <span className="ml-1.5 truncate text-muted-foreground">
            {message || c.disconnectedDesc}
          </span>
        </div>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
        >
          <RefreshCw className={`size-3 ${retrying ? 'animate-spin' : ''}`} aria-hidden />
          <span>{c.retryConnection}</span>
        </button>
      )}
    </div>
  )
}

function RetryNotice({ retry, locale }: { retry: RetryBannerState; locale: DesktopLocale }) {
  const c = COPY[locale] ?? COPY.en
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() => {
    if (retry.waitSeconds <= 0) return 0
    const elapsed = (Date.now() - retry.receivedAt) / 1000
    return Math.max(0, Math.ceil(retry.waitSeconds - elapsed))
  })

  useEffect(() => {
    if (retry.waitSeconds <= 0) {
      setRemainingSeconds(0)
      return
    }
    const computeRemaining = () => {
      const elapsed = (Date.now() - retry.receivedAt) / 1000
      return Math.max(0, Math.ceil(retry.waitSeconds - elapsed))
    }
    setRemainingSeconds(computeRemaining())
    const timer = setInterval(() => {
      const next = computeRemaining()
      setRemainingSeconds(next)
      if (next <= 0) {
        clearInterval(timer)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [retry.receivedAt, retry.waitSeconds])

  const formattedWait = formatWaitSeconds(
    remainingSeconds > 0 ? remainingSeconds : retry.waitSeconds,
  )
  const waitLabel = retry.waitSeconds > 0 && formattedWait ? c.waitingSuffix(formattedWait) : ''
  const summary = c.retrying(retry.modelRef, retry.attempt, waitLabel)

  return (
    <details
      className="group rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
      data-testid="retry-banner"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 marker:hidden">
        <RotateCw className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        <span className="font-medium text-foreground">{summary}</span>
      </summary>
      {retry.reason && (
        <p className="mt-1.5 ml-5 whitespace-pre-wrap break-words text-muted-foreground">
          {retry.reason}
        </p>
      )}
    </details>
  )
}

export interface RetryFailoverBannersProps {
  retry?: RetryBannerState | null
  failovers?: FailoverBannerItem[]
  onDismissFailover?: (id: string) => void
  disconnected?: boolean
  disconnectedMessage?: string | null
  onRetryConnection?: () => void
  retryingConnection?: boolean
  locale?: DesktopLocale
}

/**
 * Renders inline stream status banners: active retry countdown, model failover
 * notices, and optional disconnected banner with retry button.
 */
export function RetryFailoverBanners({
  retry = null,
  failovers = [],
  onDismissFailover,
  disconnected = false,
  disconnectedMessage,
  onRetryConnection,
  retryingConnection = false,
  locale = 'en',
}: RetryFailoverBannersProps) {
  if (!retry && failovers.length === 0 && !disconnected) return null
  const c = COPY[locale] ?? COPY.en

  return (
    <div className={`space-y-1.5 ${CHAT_COLUMN_CLASS}`} data-testid="stream-status-banners">
      {failovers.map((item) => {
        const summary =
          item.exhausted || item.nextRef === null
            ? c.failoverExhausted(item.failedRef)
            : c.failoverSwitched(item.failedRef, item.nextRef)

        return (
          <details
            key={item.id}
            className="group rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
            data-testid="failover-banner"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 marker:hidden">
              <span className="flex min-w-0 items-center gap-2">
                <AlertTriangle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate font-medium text-foreground">{summary}</span>
              </span>
              {onDismissFailover && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    onDismissFailover(item.id)
                  }}
                  title={c.dismissNotice}
                  aria-label={c.dismissNotice}
                  className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </summary>
            {item.reason && (
              <p className="mt-1.5 ml-5 whitespace-pre-wrap break-words text-muted-foreground">
                {item.reason}
              </p>
            )}
          </details>
        )
      })}

      {retry && <RetryNotice retry={retry} locale={locale} />}

      {disconnected && (
        <DisconnectedBanner
          message={disconnectedMessage}
          onRetry={onRetryConnection}
          retrying={retryingConnection}
          locale={locale}
        />
      )}
    </div>
  )
}
