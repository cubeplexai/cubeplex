import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Info,
  Scissors,
  Sparkle,
} from 'lucide-react'
import {
  listMemory,
  type ApiClient,
  type CitationData,
  type MemoryItem,
  type MessageAttachment,
} from '@cubeplex/core'
import { MetaContextUsageMeter, MetaCopyButton, MetaTimeChip } from '@cubeplex/ui'
import type { DesktopLocale } from '@shared/types'
import { t } from '../lib/i18n'
import {
  fetchAuthenticatedMedia,
  needsAuthenticatedFetch,
  resolveServerMediaUrl,
} from '../lib/avatar'
import { formatFileSize } from '../lib/composerHelpers'

function AttachmentImageThumb({
  url,
  alt,
  baseUrl,
  apiClient,
}: {
  url: string
  alt: string
  baseUrl?: string
  apiClient?: ApiClient | null
}) {
  const resolved = resolveServerMediaUrl(url, baseUrl)
  const shouldAuth = needsAuthenticatedFetch(resolved, baseUrl)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!resolved || !shouldAuth) {
      setBlobUrl(null)
      return
    }
    let cancelled = false
    let created: string | null = null
    const ac = new AbortController()
    void (async () => {
      try {
        const res = await fetchAuthenticatedMedia(apiClient, resolved, baseUrl, ac.signal)
        if (!res.ok) return
        const blob = await res.blob()
        if (cancelled) return
        created = URL.createObjectURL(blob)
        setBlobUrl(created)
      } catch {
        // ignore
      }
    })()
    return () => {
      cancelled = true
      ac.abort()
      if (created) URL.revokeObjectURL(created)
    }
  }, [resolved, shouldAuth, apiClient, baseUrl])

  const finalSrc = shouldAuth ? blobUrl : resolved
  if (!finalSrc) {
    return (
      <div className="grid size-12 place-items-center rounded border border-border bg-background text-muted-foreground">
        <ImageIcon className="size-4" />
      </div>
    )
  }

  return (
    <img
      src={finalSrc}
      alt={alt}
      className="h-24 max-w-[200px] rounded-md border border-border object-cover"
    />
  )
}

export function MessageAttachments({
  attachments,
  baseUrl,
  apiClient,
  onOpenExternalUrl,
}: {
  attachments?: MessageAttachment[]
  baseUrl?: string
  apiClient?: ApiClient | null
  onOpenExternalUrl?: (url: string) => void
}) {
  if (!attachments || attachments.length === 0) return null

  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {attachments.map((att) => {
        const imageUrl = att.thumbnail_url || att.download_url
        if (att.kind === 'image' && imageUrl) {
          return (
            <AttachmentImageThumb
              key={att.file_id}
              url={imageUrl}
              alt={att.filename}
              baseUrl={baseUrl}
              apiClient={apiClient}
            />
          )
        }
        const dlUrl = resolveServerMediaUrl(att.download_url, baseUrl)
        const handleDownloadAttachment = async () => {
          if (!dlUrl) return
          if (needsAuthenticatedFetch(dlUrl, baseUrl)) {
            try {
              const res = await fetchAuthenticatedMedia(apiClient, dlUrl, baseUrl)
              if (!res.ok) return
              const blob = await res.blob()
              const objUrl = URL.createObjectURL(blob)
              const link = document.createElement('a')
              link.href = objUrl
              link.download = att.filename || 'attachment'
              document.body.appendChild(link)
              link.click()
              link.remove()
              window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000)
            } catch {
              // ignore download errors
            }
            return
          }
          if (onOpenExternalUrl) onOpenExternalUrl(dlUrl)
        }
        return (
          <button
            key={att.file_id}
            type="button"
            onClick={() => void handleDownloadAttachment()}
            className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md border border-border bg-background/80 px-2 py-1 text-left text-xs text-foreground hover:bg-background"
          >
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{att.filename}</div>
              <div className="text-[10px] text-muted-foreground">
                {formatFileSize(att.size_bytes)}
              </div>
            </div>
          </button>
        )
      })}
    </div>
  )
}

export function CompactionMarker({ locale = 'en' }: { locale?: DesktopLocale }) {
  return (
    <div className="my-3 flex items-center gap-3 text-[11px] text-muted-foreground">
      <div className="h-px flex-1 bg-border" />
      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2.5 py-0.5">
        <Scissors className="size-3" />
        <span>{t(locale, 'contextCompacted')}</span>
      </span>
      <div className="h-px flex-1 bg-border" />
    </div>
  )
}

export function CitationsBar({
  citations,
  onOpenExternalUrl,
}: {
  citations?: CitationData[]
  onOpenExternalUrl?: (url: string) => void
}) {
  if (!citations || citations.length === 0) return null
  const unique = citations.filter((c, i, arr) => {
    const key =
      c.metadata?.url || c.metadata?.title || c.metadata?.path || String(c.citation_id ?? i)
    return (
      arr.findIndex(
        (x, j) =>
          (x.metadata?.url ||
            x.metadata?.title ||
            x.metadata?.path ||
            String(x.citation_id ?? j)) === key,
      ) === i
    )
  })

  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border/60 pt-2">
      {unique.map((c, idx) => {
        const url = c.metadata?.url
        const label =
          c.metadata?.title || c.metadata?.domain || c.metadata?.path || url || `Source ${idx + 1}`
        const clickable = Boolean(url && /^https?:\/\//i.test(url) && onOpenExternalUrl)
        return (
          <button
            key={`${c.citation_id ?? idx}-${label}`}
            type="button"
            disabled={!clickable}
            onClick={() => {
              if (url && onOpenExternalUrl) onOpenExternalUrl(url)
            }}
            className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-default"
          >
            <span className="font-mono text-[10px] text-primary">[{c.citation_id || idx + 1}]</span>
            <span className="truncate">{label}</span>
            {clickable && <ExternalLink className="size-2.5 shrink-0 opacity-70" />}
          </button>
        )
      })}
    </div>
  )
}

function formatRelativeTime(
  timestamp: number | null | undefined,
  locale: DesktopLocale,
): { relative: string; absolute: string } | null {
  if (timestamp == null || timestamp <= 0) return null
  const ms = timestamp > 1e12 ? timestamp : timestamp * 1000
  const date = new Date(ms)
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  const absolute = date.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')

  let relative: string
  if (diffSec < 60) {
    relative = t(locale, 'justNow')
  } else if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60)
    relative = locale === 'zh' ? `${mins} 分钟前` : `${mins}m ago`
  } else if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600)
    relative = locale === 'zh' ? `${hrs} 小时前` : `${hrs}h ago`
  } else if (diffSec < 86400 * 7) {
    const days = Math.floor(diffSec / 86400)
    relative = locale === 'zh' ? `${days} 天前` : `${days}d ago`
  } else {
    relative = date.toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
    })
  }
  return { relative, absolute }
}

function DesktopMemoryChip({
  workspaceId,
  conversationId,
  apiClient,
  baseUrl,
  onOpenExternalUrl,
  locale = 'en',
}: {
  workspaceId?: string | null
  conversationId: string
  apiClient: ApiClient
  baseUrl?: string
  onOpenExternalUrl?: (url: string) => void
  locale?: DesktopLocale
}) {
  const [items, setItems] = useState<MemoryItem[]>([])
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    void listMemory(apiClient, {
      source_conversation_id: conversationId,
      status: 'active',
    })
      .then((list) => {
        if (!cancelled) setItems(list)
      })
      .catch(() => {
        if (!cancelled) setItems([])
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, conversationId])

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (items.length === 0) return null

  const memoryPageUrl =
    baseUrl && workspaceId
      ? `${baseUrl}/w/${workspaceId}/memory?conversation=${conversationId}`
      : null

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={t(locale, 'memory')}
        className="group/chip inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <Sparkle aria-hidden className="size-3.5" />
        <span className="font-mono tabular-nums">{items.length}</span>
        <span className="hidden group-hover/chip:inline">{t(locale, 'memory')}</span>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-1.5 w-80 rounded-lg border border-border bg-popover p-0 text-xs shadow-lg">
          <div className="flex items-center justify-between border-b border-border/50 px-3 py-2">
            <span className="font-medium text-foreground/70">
              {t(locale, 'memoryPopoverTitle')}
            </span>
            {memoryPageUrl && onOpenExternalUrl && (
              <button
                type="button"
                onClick={() => onOpenExternalUrl(memoryPageUrl)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                {t(locale, 'openInWeb')}
                <ArrowUpRight className="size-3" />
              </button>
            )}
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto px-3 py-2">
            {items.map((m) => (
              <div
                key={m.id}
                className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-foreground/90"
              >
                {m.content}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function DesktopRunInfoChip({
  runId,
  modelId,
  contextTokens,
  contextWindow,
  locale = 'en',
}: {
  runId?: string | null
  modelId?: string | null
  contextTokens?: number | null
  contextWindow?: number | null
  locale?: DesktopLocale
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const hasContextUsage =
    contextTokens != null && contextTokens > 0 && contextWindow != null && contextWindow > 0
  if (!runId && !modelId && !hasContextUsage) return null

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={t(locale, 'runInfo')}
        className="group/chip inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <Info aria-hidden className="size-3.5" />
        <span className="hidden group-hover/chip:inline">{t(locale, 'runInfo')}</span>
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-1.5 w-64 space-y-2 rounded-lg border border-border bg-popover px-3 py-2.5 text-xs shadow-lg">
          {runId && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-foreground/70">{t(locale, 'runId')}</div>
              <div className="flex items-center gap-1.5">
                <code className="min-w-0 flex-1 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {runId}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(runId)
                      .then(() => {
                        setCopied(true)
                        window.setTimeout(() => setCopied(false), 1500)
                      })
                      .catch(() => {})
                  }}
                  aria-label={t(locale, 'copy')}
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {copied ? (
                    <Check className="size-3.5 text-success-fg" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </button>
              </div>
            </div>
          )}
          {modelId && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-foreground/70">
                {t(locale, 'modelLabel')}
              </div>
              <div className="font-mono text-[11px] text-foreground/90">{modelId}</div>
            </div>
          )}
          {hasContextUsage && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-foreground/70">
                {t(locale, 'contextWindow')}
              </div>
              <MetaContextUsageMeter
                used={contextTokens}
                window={contextWindow}
                label={t(locale, 'contextWindow')}
                className="px-0 py-0 text-[11px]"
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function DesktopForkButton({
  runId,
  onFork,
  locale = 'en',
}: {
  runId: string
  onFork: (runId: string) => Promise<void>
  locale?: DesktopLocale
}) {
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        if (busy) return
        setBusy(true)
        void onFork(runId).finally(() => setBusy(false))
      }}
      aria-label={t(locale, 'fork')}
      className="group/chip inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
    >
      <GitBranch aria-hidden className="size-3.5" />
      <span className="hidden group-hover/chip:inline">{t(locale, 'fork')}</span>
    </button>
  )
}

export function MessageActionBar({
  text,
  timestamp,
  modelId,
  contextTokens,
  contextWindow,
  runId,
  workspaceId,
  conversationId,
  apiClient,
  baseUrl,
  showMemory = false,
  onForkRun,
  onOpenExternalUrl,
  locale = 'en',
  extra,
}: {
  text: string
  timestamp?: number | null
  modelId?: string
  contextTokens?: number | null
  contextWindow?: number | null
  runId?: string | null
  workspaceId?: string | null
  conversationId?: string | null
  apiClient?: ApiClient | null
  baseUrl?: string
  showMemory?: boolean
  onForkRun?: (runId: string) => Promise<void>
  onOpenExternalUrl?: (url: string) => void
  locale?: DesktopLocale
  extra?: ReactNode
}) {
  const time = formatRelativeTime(timestamp, locale)

  return (
    <>
      <MetaCopyButton
        content={text}
        labels={{ copy: t(locale, 'copy'), copied: t(locale, 'copied') }}
      />
      {extra}
      {showMemory && conversationId && apiClient && (
        <DesktopMemoryChip
          workspaceId={workspaceId}
          conversationId={conversationId}
          apiClient={apiClient}
          baseUrl={baseUrl}
          onOpenExternalUrl={onOpenExternalUrl}
          locale={locale}
        />
      )}
      <DesktopRunInfoChip
        runId={runId}
        modelId={modelId}
        contextTokens={contextTokens}
        contextWindow={contextWindow}
        locale={locale}
      />
      {runId && onForkRun && <DesktopForkButton runId={runId} onFork={onForkRun} locale={locale} />}
      {time && <MetaTimeChip label={time.relative} title={time.absolute} />}
    </>
  )
}
