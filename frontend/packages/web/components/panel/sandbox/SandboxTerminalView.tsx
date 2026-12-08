'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { createApiClient, listBackgroundTasks, stopBackgroundTask } from '@cubeplex/core'
import type { BackgroundTask } from '@cubeplex/core'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { useSandboxTerminal } from '@/hooks/useSandboxTerminal'
import { csrfHeaders } from '@/lib/csrf'
import { cn } from '@/lib/utils'

const KEEPALIVE_MS = 30_000
const INFLIGHT_TASK_STATES = new Set<BackgroundTask['state']>([
  'starting',
  'running',
  'waiting_input',
  'unknown',
])

/** Decode the ``exp`` claim (ms) from a ``/sandbox-panel/<jwt>/`` URL, if present. */
export function parsePanelTokenExpMs(url: string): number | null {
  const match = /\/sandbox-panel\/([^/?#]+)/.exec(url)
  if (!match) return null
  const parts = match[1].split('.')
  if (parts.length !== 3) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const payload = JSON.parse(atob(padded)) as { exp?: unknown }
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null
  } catch {
    return null
  }
}

interface SandboxTerminalViewProps {
  workspaceId: string
  conversationId?: string | null
  refreshRef?: React.MutableRefObject<(() => Promise<unknown>) | null>
}

function TerminalFrame({ url }: { url: string }) {
  const [loaded, setLoaded] = useState(false)

  return (
    <div className="relative h-full w-full overflow-hidden bg-black">
      {!loaded && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center
            bg-black text-sm text-white/60"
        >
          Starting terminal…
        </div>
      )}
      <iframe
        title="Sandbox terminal"
        src={url}
        className={cn('h-full w-full border-0', !loaded && 'opacity-0')}
        allow="fullscreen; clipboard-read; clipboard-write"
        onLoad={() => setLoaded(true)}
      />
    </div>
  )
}

export function SandboxTerminalView({
  workspaceId,
  conversationId,
  refreshRef,
}: SandboxTerminalViewProps) {
  const { url, loading, error, refresh } = useSandboxTerminal(workspaceId, true, conversationId)
  const [frameKey, setFrameKey] = useState(0)
  const [disconnectedUrl, setDisconnectedUrl] = useState<string | null>(null)
  const [expiredUrl, setExpiredUrl] = useState<string | null>(null)

  const sandboxGone = Boolean(url && disconnectedUrl === url)
  const tokenExpired = Boolean(url && expiredUrl === url)
  const expMs = useMemo(() => (url ? parsePanelTokenExpMs(url) : null), [url])

  const handleRefresh = useCallback(async () => {
    setDisconnectedUrl(null)
    setExpiredUrl(null)
    setFrameKey((k) => k + 1)
    return refresh()
  }, [refresh])

  useEffect(() => {
    if (refreshRef) refreshRef.current = () => handleRefresh()
    return () => {
      if (refreshRef) refreshRef.current = null
    }
  }, [refreshRef, handleRefresh])

  useEffect(() => {
    if (!url || sandboxGone) return
    let cancelled = false
    const convQs = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : ''
    const ping = async () => {
      try {
        const res = await fetch(`/api/v1/ws/${workspaceId}/browser/keepalive${convQs}`, {
          method: 'POST',
          credentials: 'include',
          headers: csrfHeaders(),
        })
        if (!cancelled && res.status === 404) {
          setDisconnectedUrl(url)
        }
      } catch {
        // Transient network error — keep trying on next interval.
      }
    }
    const id = setInterval(() => void ping(), KEEPALIVE_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [workspaceId, url, conversationId, sandboxGone])

  useEffect(() => {
    if (!url || expMs === null) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const checkExpiry = () => {
      const remaining = expMs - Date.now()
      if (remaining <= 0) {
        setExpiredUrl(url)
        return
      }
      // Cap single setTimeout delay to 2^31 - 1 ms (~24.8 days) and re-check on
      // focus/visibilitychange in case the tab slept past expMs.
      timer = setTimeout(checkExpiry, Math.min(remaining, 0x7fffffff))
    }
    checkExpiry()
    const onWake = () => {
      if (Date.now() >= expMs) setExpiredUrl(url)
    }
    window.addEventListener('focus', onWake)
    document.addEventListener('visibilitychange', onWake)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('focus', onWake)
      document.removeEventListener('visibilitychange', onWake)
    }
  }, [url, expMs])

  let terminal: React.ReactNode = null
  if (loading) {
    terminal = (
      <div
        className="flex h-full items-center justify-center
          bg-black text-sm text-white/60"
      >
        Starting terminal…
      </div>
    )
  } else if (error) {
    terminal = (
      <div
        className="flex h-full flex-col items-center
          justify-center gap-3 text-sm"
      >
        <p className="text-destructive">Could not start terminal. {error.message}</p>
        <Button type="button" onClick={() => void handleRefresh()} variant="outline" size="sm">
          <RefreshCw className="size-3" />
          Retry
        </Button>
      </div>
    )
  } else if (sandboxGone) {
    terminal = (
      <div
        className="flex h-full flex-col items-center justify-center gap-3
          bg-black text-sm text-white/80"
      >
        <p>Terminal session disconnected.</p>
        <Button
          type="button"
          onClick={() => void handleRefresh()}
          variant="outline"
          size="sm"
          autoFocus
        >
          <RefreshCw className="size-3" />
          Reconnect
        </Button>
      </div>
    )
  } else if (url) {
    terminal = (
      <div className="relative flex h-full flex-col">
        {tokenExpired && (
          <div
            className="flex items-center justify-between gap-2 border-b
              border-border bg-muted/60 px-3 py-1.5 text-xs"
          >
            <span className="text-muted-foreground">
              Terminal token expired. Reconnect if the session is unresponsive.
            </span>
            <Button type="button" onClick={() => void handleRefresh()} variant="outline" size="xs">
              <RefreshCw className="size-3" />
              Reconnect
            </Button>
          </div>
        )}
        <div className="min-h-0 flex-1">
          <TerminalFrame key={`${url}-${frameKey}`} url={url} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {conversationId ? (
        <RunningCommandList workspaceId={workspaceId} conversationId={conversationId} />
      ) : null}
      <div className="min-h-0 flex-1">{terminal}</div>
    </div>
  )
}

function RunningCommandList({
  workspaceId,
  conversationId,
}: {
  workspaceId: string
  conversationId: string
}) {
  const t = useTranslations('backgroundTasks')
  const [rows, setRows] = useState<BackgroundTask[]>([])
  const [stopping, setStopping] = useState<string | null>(null)
  const load = useCallback(async () => {
    const client = createApiClient('')
    client.setWorkspaceId(workspaceId)
    try {
      const tasks = await listBackgroundTasks(client, conversationId)
      setRows(
        tasks.filter((task) => task.kind === 'command' && INFLIGHT_TASK_STATES.has(task.state)),
      )
    } catch {
      // Keep the last durable snapshot visible through a transient refresh failure.
    }
  }, [workspaceId, conversationId])

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0)
    const id = setInterval(() => void load(), 5000)
    return () => {
      clearTimeout(initial)
      clearInterval(id)
    }
  }, [load])

  const stop = async (task: BackgroundTask) => {
    setStopping(task.id)
    try {
      const client = createApiClient('')
      client.setWorkspaceId(workspaceId)
      await stopBackgroundTask(client, conversationId, task.id)
      await load()
    } catch {
      toast.error(t('stopFailed'))
    } finally {
      setStopping(null)
    }
  }

  if (rows.length === 0) return null
  return (
    <ul className="border-b border-border bg-muted/40 px-3 py-2 text-xs">
      {rows.map((row) => {
        const stopRequested = row.stop_requested_at !== null
        const canStop = row.capabilities.can_stop
        return (
          <li key={row.id} className="flex items-center justify-between gap-2 py-0.5">
            <span className="min-w-0 truncate">
              {row.description || row.id}
              <span className="ml-1 text-muted-foreground">· {formatElapsed(row.created_at)}</span>
            </span>
            {canStop || stopRequested ? (
              <Button
                type="button"
                className="shrink-0"
                variant="destructive"
                size="xs"
                aria-label={`Stop ${row.description || row.id}`}
                disabled={stopping === row.id || stopRequested}
                onClick={() => void stop(row)}
              >
                {stopping === row.id || stopRequested ? 'Stopping…' : 'Stop'}
              </Button>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

function formatElapsed(startedAt: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
