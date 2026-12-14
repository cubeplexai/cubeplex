import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, FileText, Image as ImageIcon, Scissors } from 'lucide-react'
import type { ApiClient, CitationData, MessageAttachment } from '@cubeplex/core'
import { MetaCopyButton, MetaModelChip, MetaTimeChip } from '@cubeplex/ui'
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

export function CompactionMarker() {
  return (
    <div className="my-3 flex items-center gap-3 text-[11px] text-muted-foreground">
      <div className="h-px flex-1 bg-border" />
      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2.5 py-0.5">
        <Scissors className="size-3" />
        <span>Context compacted</span>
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

export function MessageActionBar({
  text,
  timestamp,
  modelId,
  locale = 'en',
  extra,
}: {
  text: string
  timestamp?: number | null
  modelId?: string
  locale?: DesktopLocale
  extra?: ReactNode
}) {
  const formattedTime =
    timestamp != null && timestamp > 0
      ? new Date(timestamp > 1e12 ? timestamp : timestamp * 1000).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null

  return (
    <>
      <MetaCopyButton
        content={text}
        labels={{ copy: t(locale, 'copy'), copied: t(locale, 'copied') }}
      />
      {extra}
      <MetaModelChip modelId={modelId} />
      {formattedTime && <MetaTimeChip label={formattedTime} />}
    </>
  )
}
