import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Image as ImageIcon,
  Layers,
  Loader2,
  Paperclip,
  ShieldCheck,
} from 'lucide-react'
import type { ApiClient, ToolResultMessage } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import {
  fetchAuthenticatedMedia,
  needsAuthenticatedFetch,
  resolveServerMediaUrl,
} from '../lib/avatar'
import { formatFileSize } from '../lib/composerHelpers'
import {
  parseGenerateImageCard,
  parsePresentFileCard,
  parseSaveArtifactCard,
  parseShowWidgetCard,
  parseSubagentCard,
  type ParsedGenerateImageCard,
  type ParsedPresentFileCard,
  type ParsedSaveArtifactCard,
  type ParsedShowWidgetCard,
  type ParsedSubagentCard,
  type RichToolCardName,
} from '../lib/streamSteerAndRetry'

const COPY = {
  en: {
    running: 'Running',
    done: 'Done',
    error: 'Error',
    showSummary: 'Show result summary',
    hideSummary: 'Hide result summary',
    noSummary: 'No summary output yet.',
    openArtifact: 'Open in Artifacts',
    savingArtifact: 'Saving artifact…',
    generatingImage: 'Generating image…',
    imageUnavailable: 'Image preview unavailable',
    loadingFile: 'Preparing file…',
    download: 'Download',
    open: 'Open',
    preview: 'Preview',
    source: 'Source',
    sandboxNotice: 'Sandboxed preview (network isolated)',
    preparingWidget: 'Preparing widget…',
  },
  zh: {
    running: '运行中',
    done: '已完成',
    error: '失败',
    showSummary: '查看结果摘要',
    hideSummary: '收起结果摘要',
    noSummary: '暂无输出摘要。',
    openArtifact: '在产物面板打开',
    savingArtifact: '正在保存产物…',
    generatingImage: '正在生成图片…',
    imageUnavailable: '图片预览不可用',
    loadingFile: '正在准备文件…',
    download: '下载',
    open: '打开',
    preview: '预览',
    source: '源码',
    sandboxNotice: '沙箱隔离预览（已禁止网络访问）',
    preparingWidget: '正在准备组件…',
  },
} as const

const FALLBACK_WIDGET_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
  "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
  "font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';\">"

function resolveWidgetThemeStyle(): string {
  const isDark =
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  const fallback = isDark
    ? {
        bg: '#16161a',
        fg: '#f4f4f5',
        muted: '#222228',
        border: '#2e2e36',
        accent: '#60a5fa',
      }
    : {
        bg: '#ffffff',
        fg: '#18181b',
        muted: '#f4f4f5',
        border: '#e4e4e7',
        accent: '#2563eb',
      }
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const cs = window.getComputedStyle(document.documentElement)
    const read = (v: string, fb: string) => cs.getPropertyValue(v).trim() || fb
    fallback.bg = read('--color-background', fallback.bg)
    fallback.fg = read('--color-foreground', fallback.fg)
    fallback.muted = read('--color-raised', fallback.muted)
    fallback.border = read('--color-border', fallback.border)
    fallback.accent = read('--color-primary', fallback.accent)
  }
  return (
    `<style>:root{--bg:${fallback.bg};--fg:${fallback.fg};` +
    `--muted:${fallback.muted};--border:${fallback.border};--accent:${fallback.accent};}` +
    'html,body{margin:0;padding:12px;font-family:system-ui,-apple-system,sans-serif;' +
    'background:var(--bg);color:var(--fg);box-sizing:border-box;}</style>'
  )
}

function wrapSandboxedWidgetHtml(code: string, includeFallbackCsp = false): string {
  const headInject = `${includeFallbackCsp ? FALLBACK_WIDGET_CSP_META : ''}${resolveWidgetThemeStyle()}`
  if (/<head\b[^>]*>/i.test(code)) {
    return code.replace(/<head\b[^>]*>/i, `$&${headInject}`)
  }
  if (/<html\b[^>]*>/i.test(code)) {
    return code.replace(/<html\b[^>]*>/i, `$&<head>${headInject}</head>`)
  }
  return `<!doctype html><html><head>${headInject}</head><body>${code}</body></html>`
}

function useAuthenticatedBlobUrl(
  rawPath: string | null,
  baseUrl: string | null | undefined,
  apiClient: ApiClient | null | undefined,
): { src: string | null; loading: boolean; failed: boolean } {
  const resolved = resolveServerMediaUrl(rawPath, baseUrl)
  const shouldAuth = needsAuthenticatedFetch(resolved, baseUrl)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState<boolean>(false)
  const [failed, setFailed] = useState<boolean>(false)

  useEffect(() => {
    if (!resolved) {
      setBlobUrl(null)
      setLoading(false)
      setFailed(false)
      return
    }
    if (!shouldAuth) {
      setBlobUrl(null)
      setLoading(false)
      setFailed(false)
      return
    }
    let cancelled = false
    let created: string | null = null
    const ac = new AbortController()
    setLoading(true)
    setFailed(false)
    void (async () => {
      try {
        const res = await fetchAuthenticatedMedia(apiClient, resolved, baseUrl, ac.signal)
        if (!res.ok) {
          if (!cancelled) setFailed(true)
          return
        }
        const blob = await res.blob()
        if (cancelled) return
        created = URL.createObjectURL(blob)
        setBlobUrl(created)
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      ac.abort()
      if (created) URL.revokeObjectURL(created)
    }
  }, [resolved, shouldAuth, apiClient, baseUrl])

  return {
    src: shouldAuth ? blobUrl : resolved,
    loading,
    failed,
  }
}

function StatusPill({
  status,
  locale,
}: {
  status: 'running' | 'done' | 'error'
  locale: DesktopLocale
}) {
  const c = COPY[locale] ?? COPY.en
  if (status === 'running') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
        <Loader2 className="size-2.5 animate-spin" aria-hidden />
        <span>{c.running}</span>
      </span>
    )
  }
  if (status === 'error') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-[10px] font-medium text-destructive">
        <AlertCircle className="size-2.5" aria-hidden />
        <span>{c.error}</span>
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
      <CheckCircle2 className="size-2.5 text-emerald-500" aria-hidden />
      <span>{c.done}</span>
    </span>
  )
}

function SubagentToolCard({ card, locale }: { card: ParsedSubagentCard; locale: DesktopLocale }) {
  const c = COPY[locale] ?? COPY.en
  const [expanded, setExpanded] = useState(false)
  const hasSummary = card.resultSummary.length > 0

  return (
    <div
      className="my-2 rounded-lg border border-border bg-card p-3 text-xs"
      data-testid="rich-card-subagent"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted/60 text-foreground">
            <Bot className="size-3.5" aria-hidden />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{card.name}</span>
              {card.role && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {card.role}
                </span>
              )}
            </div>
            {card.task && <p className="mt-1 line-clamp-2 text-muted-foreground">{card.task}</p>}
          </div>
        </div>
        <StatusPill status={card.status} locale={locale} />
      </div>

      {hasSummary && (
        <div className="mt-2.5 border-t border-border/70 pt-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" aria-hidden />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden />
            )}
            <span>{expanded ? c.hideSummary : c.showSummary}</span>
          </button>
          {expanded && (
            <pre className="mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/70 p-2 font-mono text-[11px] text-foreground">
              {card.resultSummary}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

function artifactTypeIcon(type: string) {
  const lower = type.toLowerCase()
  if (lower === 'image') return <FileImage className="size-4 text-primary" aria-hidden />
  if (lower === 'code' || lower === 'website' || lower === 'html') {
    return <FileCode2 className="size-4 text-primary" aria-hidden />
  }
  return <FileText className="size-4 text-primary" aria-hidden />
}

function SaveArtifactToolCard({
  card,
  locale,
  onOpenArtifact,
}: {
  card: ParsedSaveArtifactCard
  locale: DesktopLocale
  onOpenArtifact?: (artifactId: string) => void
}) {
  const c = COPY[locale] ?? COPY.en
  const canOpen = Boolean(card.artifactId && onOpenArtifact && card.status !== 'error')

  return (
    <div
      className="my-2 rounded-lg border border-border bg-card p-3 text-xs"
      data-testid="rich-card-save-artifact"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-muted/50">
            {artifactTypeIcon(card.artifactType)}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{card.title}</span>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                {card.artifactType}
              </span>
              {card.version !== null && card.version > 1 && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  v{card.version}
                </span>
              )}
            </div>
            {card.status === 'running' && (
              <p className="mt-0.5 text-[11px] text-muted-foreground">{c.savingArtifact}</p>
            )}
            {card.errorMessage && (
              <p className="mt-0.5 truncate text-[11px] text-destructive">{card.errorMessage}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {canOpen ? (
            <button
              type="button"
              onClick={() => {
                if (card.artifactId) onOpenArtifact?.(card.artifactId)
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Eye className="size-3.5" aria-hidden />
              <span>{c.openArtifact}</span>
            </button>
          ) : (
            <StatusPill status={card.status} locale={locale} />
          )}
        </div>
      </div>
    </div>
  )
}

function GenerateImageToolCard({
  card,
  baseUrl,
  apiClient,
  locale,
  onOpenArtifact,
}: {
  card: ParsedGenerateImageCard
  baseUrl?: string | null
  apiClient?: ApiClient | null
  locale: DesktopLocale
  onOpenArtifact?: (artifactId: string) => void
}) {
  const c = COPY[locale] ?? COPY.en
  const { src, loading, failed } = useAuthenticatedBlobUrl(card.previewPath, baseUrl, apiClient)
  const canOpen = Boolean(card.artifactId && onOpenArtifact)

  const handleOpen = () => {
    if (card.artifactId) onOpenArtifact?.(card.artifactId)
  }

  return (
    <div
      className="my-2 overflow-hidden rounded-lg border border-border bg-card text-xs"
      data-testid="rich-card-generate-image"
    >
      <div className="relative bg-muted/30">
        {src && !failed ? (
          <button
            type="button"
            onClick={canOpen ? handleOpen : undefined}
            disabled={!canOpen}
            className="block w-full text-left disabled:cursor-default"
          >
            <img
              src={src}
              alt={card.prompt || card.title}
              className="max-h-96 w-full object-contain"
            />
          </button>
        ) : (
          <div className="flex aspect-[4/3] max-h-64 flex-col items-center justify-center gap-2 px-4 text-muted-foreground">
            {card.status === 'running' || loading ? (
              <>
                <Loader2 className="size-5 animate-spin" aria-hidden />
                <span>{c.generatingImage}</span>
              </>
            ) : (
              <>
                <ImageIcon className="size-5 opacity-60" aria-hidden />
                <span>{card.errorMessage || c.imageUnavailable}</span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
        <p
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={card.prompt || card.title}
        >
          {card.prompt || card.title}
        </p>
        {canOpen && (
          <button
            type="button"
            onClick={handleOpen}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            <Eye className="size-3" aria-hidden />
            <span>{c.openArtifact}</span>
          </button>
        )}
      </div>
    </div>
  )
}

function PresentFileToolCard({
  card,
  baseUrl,
  apiClient,
  locale,
  onOpenExternalUrl,
}: {
  card: ParsedPresentFileCard
  baseUrl?: string | null
  apiClient?: ApiClient | null
  locale: DesktopLocale
  onOpenExternalUrl?: (url: string) => void
}) {
  const c = COPY[locale] ?? COPY.en
  const [downloading, setDownloading] = useState(false)
  const isImage =
    card.kindLabel === 'image' || Boolean(card.mimeType && card.mimeType.startsWith('image/'))
  const { src: imageSrc, failed: imageFailed } = useAuthenticatedBlobUrl(
    isImage ? card.contentPath : null,
    baseUrl,
    apiClient,
  )
  const resolvedUrl = resolveServerMediaUrl(card.contentPath, baseUrl)

  const handleDownload = async () => {
    if (!resolvedUrl) return
    setDownloading(true)
    try {
      const res = await fetchAuthenticatedMedia(apiClient, resolvedUrl, baseUrl)
      if (!res.ok) {
        onOpenExternalUrl?.(resolvedUrl)
        return
      }
      const blob = await res.blob()
      const blobUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = blobUrl
      anchor.download = card.filename || 'download'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
    } catch {
      onOpenExternalUrl?.(resolvedUrl)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      className="my-2 overflow-hidden rounded-lg border border-border bg-card text-xs"
      data-testid="rich-card-present-file"
    >
      {isImage && imageSrc && !imageFailed && (
        <div className="border-b border-border bg-muted/30">
          <img
            src={imageSrc}
            alt={card.caption || card.filename}
            className="max-h-80 w-full object-contain"
          />
        </div>
      )}

      <div className="flex items-center justify-between gap-3 p-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-muted/50 text-muted-foreground">
            <Paperclip className="size-4" aria-hidden />
          </div>
          <div className="min-w-0">
            <div className="truncate font-medium text-foreground">{card.filename}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              {card.sizeBytes !== null && (
                <span className="font-mono">{formatFileSize(card.sizeBytes)}</span>
              )}
              {card.path && (
                <span className="truncate font-mono" title={card.path}>
                  {card.path}
                </span>
              )}
              {card.status === 'running' && <span>{c.loadingFile}</span>}
              {card.errorMessage && <span className="text-destructive">{card.errorMessage}</span>}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {resolvedUrl && card.status !== 'error' ? (
            <button
              type="button"
              onClick={() => void handleDownload()}
              disabled={downloading}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {downloading ? (
                <Loader2 className="size-3 animate-spin" aria-hidden />
              ) : (
                <Download className="size-3" aria-hidden />
              )}
              <span>{c.download}</span>
            </button>
          ) : (
            <StatusPill status={card.status} locale={locale} />
          )}
        </div>
      </div>
    </div>
  )
}

function ShowWidgetToolCard({
  card,
  locale,
  running = false,
}: {
  card: ParsedShowWidgetCard
  locale: DesktopLocale
  running?: boolean
}) {
  const c = COPY[locale] ?? COPY.en
  const [mode, setMode] = useState<'preview' | 'source'>('preview')
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [themeTick, setThemeTick] = useState(0)
  const hasCode = card.widgetCode.trim().length > 0
  const hasDesktopPreview = Boolean(
    typeof window !== 'undefined' && window.cubeplexDesktop?.preview?.registerHtml,
  )
  const frameHeight = card.height ? Math.min(Math.max(card.height, 140), 560) : 280

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setThemeTick((n) => n + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  const wrappedHtml = useMemo(() => {
    void themeTick
    return hasCode ? wrapSandboxedWidgetHtml(card.widgetCode, !hasDesktopPreview) : ''
  }, [hasCode, card.widgetCode, hasDesktopPreview, themeTick])

  useEffect(() => {
    if (!hasCode || running || mode !== 'preview') {
      return
    }
    const registerHtml = window.cubeplexDesktop?.preview?.registerHtml
    if (!registerHtml) {
      setPreviewUrl(null)
      return
    }
    let cancelled = false
    setPreviewUrl(null)
    void registerHtml(wrappedHtml)
      .then((url) => {
        if (!cancelled) setPreviewUrl(url)
      })
      .catch(() => {
        if (!cancelled) setPreviewUrl(null)
      })
    return () => {
      cancelled = true
    }
  }, [hasCode, running, mode, wrappedHtml])

  return (
    <div
      className="my-2 overflow-hidden rounded-lg border border-border bg-card text-xs"
      data-testid="rich-card-show-widget"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Layers className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="truncate font-medium text-foreground">{card.title}</span>
          <span className="hidden items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline-flex">
            <ShieldCheck className="size-2.5" aria-hidden />
            <span>{c.sandboxNotice}</span>
          </span>
        </div>

        {hasCode && (
          <div className="flex shrink-0 items-center rounded-md border border-border bg-background p-0.5">
            <button
              type="button"
              onClick={() => setMode('preview')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                mode === 'preview'
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Eye className="size-3" aria-hidden />
              <span>{c.preview}</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('source')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                mode === 'source'
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Code2 className="size-3" aria-hidden />
              <span>{c.source}</span>
            </button>
          </div>
        )}
      </div>

      {card.status === 'error' ? (
        <div className="flex items-center gap-2 px-3 py-3 text-destructive">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden />
          <span>{card.errorMessage || c.error}</span>
        </div>
      ) : running && (!hasCode || mode === 'preview') ? (
        <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          <span>{c.preparingWidget}</span>
        </div>
      ) : !hasCode ? (
        <div className="px-3 py-3 text-muted-foreground">{c.error}</div>
      ) : mode === 'preview' ? (
        hasDesktopPreview ? (
          previewUrl ? (
            <iframe
              title={card.title}
              sandbox="allow-scripts"
              src={previewUrl}
              style={{ height: frameHeight }}
              className="block w-full border-0 bg-background"
            />
          ) : (
            <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              <span>{c.preparingWidget}</span>
            </div>
          )
        ) : (
          <iframe
            title={card.title}
            sandbox="allow-scripts"
            srcDoc={wrappedHtml}
            style={{ height: frameHeight }}
            className="block w-full border-0 bg-background"
          />
        )
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words bg-background/70 p-3 font-mono text-[11px] text-foreground">
          {card.widgetCode}
        </pre>
      )}
    </div>
  )
}

export interface RichToolCardProps {
  name: RichToolCardName
  args: Record<string, unknown> | string
  result?: ToolResultMessage | string | null
  running?: boolean
  workspaceId?: string | null
  conversationId?: string | null
  baseUrl?: string | null
  apiClient?: ApiClient | null
  locale?: DesktopLocale
  onOpenArtifact?: (artifactId: string) => void
  onOpenExternalUrl?: (url: string) => void
}

/**
 * Dispatches inline rich tool cards for `subagent`, `save_artifact`,
 * `generate_image`, `present_file`, and `show_widget`.
 */
export function RichToolCard({
  name,
  args,
  result,
  running = false,
  workspaceId,
  conversationId,
  baseUrl,
  apiClient,
  locale = 'en',
  onOpenArtifact,
  onOpenExternalUrl,
}: RichToolCardProps) {
  const ctx = { workspaceId, conversationId, running }

  switch (name) {
    case 'subagent':
      return <SubagentToolCard card={parseSubagentCard(args, result, ctx)} locale={locale} />
    case 'save_artifact':
      return (
        <SaveArtifactToolCard
          card={parseSaveArtifactCard(args, result, ctx)}
          locale={locale}
          onOpenArtifact={onOpenArtifact}
        />
      )
    case 'generate_image':
      return (
        <GenerateImageToolCard
          card={parseGenerateImageCard(args, result, ctx)}
          baseUrl={baseUrl}
          apiClient={apiClient}
          locale={locale}
          onOpenArtifact={onOpenArtifact}
        />
      )
    case 'present_file':
      return (
        <PresentFileToolCard
          card={parsePresentFileCard(args, result, ctx)}
          baseUrl={baseUrl}
          apiClient={apiClient}
          locale={locale}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      )
    case 'show_widget':
      return (
        <ShowWidgetToolCard
          card={parseShowWidgetCard(args, result, ctx)}
          locale={locale}
          running={running}
        />
      )
  }
}
