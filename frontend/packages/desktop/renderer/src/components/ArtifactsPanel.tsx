import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Globe,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import {
  isMarkdownArtifact,
  listArtifacts,
  requestPreviewToken,
  type ApiClient,
  type Artifact,
} from '@cubeplex/core'
import { resolveServerMediaUrl } from '../lib/avatar'
import {
  classifyFileByNameAndMime,
  parseCsvRows,
  type DesktopPreviewKind,
} from '../lib/filePreviewHelpers'
import { t } from '../lib/i18n'
import { MarkdownContent } from './MarkdownContent'
import type { DesktopLocale } from '@shared/types'

interface ArtifactsPanelProps {
  apiClient: ApiClient | null
  baseUrl: string
  conversationId: string | null
  refreshKey: number
  selectedArtifactId?: string | null
  locale?: DesktopLocale
  onOpenExternalUrl: (url: string) => void
}

export type ArtifactPreviewKind = DesktopPreviewKind

const OFFICE_EXT_RE = /\.(docx|xlsx|pptx)$/i

export function isOfficeArtifact(artifact: Artifact): boolean {
  const name = artifactEntryFile(artifact)
  return OFFICE_EXT_RE.test(name)
}

export function artifactEntryFile(artifact: Artifact): string {
  if (artifact.entry_file) return artifact.entry_file.replace(/^\/+/, '')
  const fromPath = (artifact.path || '').split('/').filter(Boolean).pop()
  if (fromPath) return fromPath
  return (artifact.name || 'index.html').replace(/^\/+/, '')
}

export function extractDownloadFilename(
  contentDisposition: string | null,
  contentType: string | null,
  artifact: Artifact,
): string {
  if (contentDisposition) {
    const utf8Match = /filename\*=UTF-8''([^;\n]+)/i.exec(contentDisposition)
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1])
      } catch {
        // fall through
      }
    }
    const plainMatch = /filename="?([^";\n]+)"?/i.exec(contentDisposition)
    if (plainMatch?.[1]) return plainMatch[1].trim()
  }
  const base = artifactEntryFile(artifact) || artifact.name || 'artifact'
  if (contentType && contentType.toLowerCase().includes('tar') && !base.endsWith('.tar')) {
    return `${base}.tar`
  }
  return base
}

export function buildArtifactPreviewPath(conversationId: string, artifact: Artifact): string {
  const encodedPath = artifactEntryFile(artifact)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
  return `/api/v1/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifact.id)}/preview/v${artifact.version}/${encodedPath}`
}

export function buildArtifactDownloadPath(conversationId: string, artifact: Artifact): string {
  return `/api/v1/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifact.id)}/download?version=${artifact.version}`
}

export function classifyArtifact(artifact: Artifact): ArtifactPreviewKind {
  if (isOfficeArtifact(artifact)) return 'office'
  if (artifact.artifact_type === 'image') return 'image'
  if (artifact.artifact_type === 'website') return 'html'
  if (isMarkdownArtifact(artifact)) return 'markdown'
  const byFile = classifyFileByNameAndMime(artifactEntryFile(artifact), artifact.mime_type)
  if (byFile !== 'other') return byFile
  if (artifact.artifact_type === 'code' || artifact.artifact_type === 'data') {
    return 'code'
  }
  return 'other'
}

export function wrapSandboxedHtml(html: string): string {
  const cspMeta =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;\">"
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, `$&${cspMeta}`)
  }
  return `${cspMeta}${html}`
}

function artifactIcon(kind: ArtifactPreviewKind) {
  switch (kind) {
    case 'image':
      return <FileImage className="size-3.5 shrink-0 text-primary" />
    case 'html':
      return <Globe className="size-3.5 shrink-0 text-primary" />
    case 'markdown':
      return <FileText className="size-3.5 shrink-0 text-primary" />
    default:
      return <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
  }
}

export function ArtifactsPanel({
  apiClient,
  baseUrl,
  conversationId,
  refreshKey,
  selectedArtifactId = null,
  locale = 'en',
  onOpenExternalUrl,
}: ArtifactsPanelProps) {
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const listReqIdRef = useRef(0)

  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewText, setPreviewText] = useState<string | null>(null)
  const [previewHtmlUrl, setPreviewHtmlUrl] = useState<string | null>(null)
  const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null)
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null)
  const [resolvedKind, setResolvedKind] = useState<ArtifactPreviewKind | null>(null)
  const [officeViewerUrl, setOfficeViewerUrl] = useState<string | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview')
  const [copied, setCopied] = useState(false)

  const fetchList = useCallback(() => {
    const reqId = ++listReqIdRef.current
    if (!apiClient || !conversationId) {
      setArtifacts([])
      setSelectedId(null)
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    void listArtifacts(apiClient, conversationId)
      .then((list) => {
        if (listReqIdRef.current !== reqId) return
        setArtifacts(list)
        setSelectedId((prev) => (prev && list.some((a) => a.id === prev) ? prev : null))
      })
      .catch((err: unknown) => {
        if (listReqIdRef.current !== reqId) return
        setError(err instanceof Error ? err.message : 'Failed to load artifacts')
      })
      .finally(() => {
        if (listReqIdRef.current === reqId) setLoading(false)
      })
  }, [apiClient, conversationId])

  useEffect(() => {
    if (selectedArtifactId) {
      setSelectedId(selectedArtifactId)
    }
  }, [selectedArtifactId])

  useEffect(() => {
    fetchList()
  }, [fetchList, refreshKey])

  const selected = artifacts.find((a) => a.id === selectedId) ?? null
  const previewKind = selected ? classifyArtifact(selected) : null

  useEffect(() => {
    if (!apiClient || !conversationId || !selected || !previewKind) {
      setPreviewText(null)
      setPreviewHtmlUrl(null)
      setPreviewPdfUrl(null)
      setPreviewBlobUrl(null)
      setResolvedKind(null)
      setOfficeViewerUrl(null)
      setPreviewError(null)
      setDownloadError(null)
      return
    }

    let cancelled = false
    let createdBlobUrl: string | null = null
    const ac = new AbortController()
    setPreviewLoading(true)
    setPreviewError(null)
    setDownloadError(null)
    setPreviewText(null)
    setPreviewHtmlUrl(null)
    setPreviewPdfUrl(null)
    setPreviewBlobUrl(null)
    setResolvedKind(previewKind)
    setOfficeViewerUrl(null)
    setViewMode('preview')

    void (async () => {
      try {
        if (previewKind === 'office') {
          const token = await requestPreviewToken(
            apiClient,
            conversationId,
            selected.id,
            selected.version,
          )
          if (cancelled) return
          const msLocale = locale === 'zh' ? 'zh-CN' : 'en-US'
          const resolved = resolveServerMediaUrl(token.viewer_url, baseUrl)
          setOfficeViewerUrl(
            resolved ? `${resolved}${resolved.includes('?') ? '&' : '?'}ui=${msLocale}` : null,
          )
          return
        }

        const previewPath = buildArtifactPreviewPath(conversationId, selected)
        let res = await apiClient.fetchRaw(previewPath, {
          method: 'GET',
          cache: 'no-store',
          signal: ac.signal,
        })
        if (!res.ok) {
          const dlPath = buildArtifactDownloadPath(conversationId, selected)
          res = await apiClient.fetchRaw(dlPath, {
            method: 'GET',
            cache: 'no-store',
            signal: ac.signal,
          })
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        if (cancelled) return

        const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
        if (contentType.includes('application/x-tar') || contentType.includes('application/zip')) {
          return
        }

        const effectiveKind: ArtifactPreviewKind =
          previewKind === 'other'
            ? classifyFileByNameAndMime(artifactEntryFile(selected), contentType)
            : previewKind
        setResolvedKind(effectiveKind)

        if (effectiveKind === 'other') {
          return
        }

        if (effectiveKind === 'pdf') {
          const buf = new Uint8Array(await res.arrayBuffer())
          if (cancelled) return
          const registerPdf = window.cubeplexDesktop?.preview?.registerPdf
          if (registerPdf) {
            const pdfUrl = await registerPdf(buf)
            if (cancelled) return
            setPreviewPdfUrl(pdfUrl)
          }
          return
        }

        if (effectiveKind === 'image' || effectiveKind === 'video' || effectiveKind === 'audio') {
          const blob = await res.blob()
          if (cancelled) return
          createdBlobUrl = URL.createObjectURL(blob)
          setPreviewBlobUrl(createdBlobUrl)
        } else {
          const text = await res.text()
          if (cancelled) return
          if (effectiveKind === 'html' && window.cubeplexDesktop?.preview?.registerHtml) {
            const url = await window.cubeplexDesktop.preview.registerHtml(text)
            if (cancelled) return
            setPreviewHtmlUrl(url)
          }
          setPreviewText(text)
        }
      } catch (err) {
        if (!cancelled && (err as Error).name !== 'AbortError') {
          setPreviewError(err instanceof Error ? err.message : 'Failed to load preview')
        }
      } finally {
        if (!cancelled) setPreviewLoading(false)
      }
    })()

    return () => {
      cancelled = true
      ac.abort()
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl)
    }
  }, [apiClient, baseUrl, conversationId, selected, previewKind, locale])

  const handleDownload = async () => {
    if (!apiClient || !conversationId || !selected) return
    setDownloadError(null)
    try {
      const dlPath = buildArtifactDownloadPath(conversationId, selected)
      const res = await apiClient.fetchRaw(dlPath, { method: 'GET', cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = extractDownloadFilename(
        res.headers.get('content-disposition'),
        res.headers.get('content-type'),
        selected,
      )
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download failed')
    }
  }

  const handleCopy = () => {
    if (!previewText) return
    void navigator.clipboard
      ?.writeText(previewText)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => {})
  }

  if (!conversationId) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
        <FileCode2 className="mb-2 size-5" />
        <p className="font-medium text-foreground">No conversation selected</p>
        <p className="mt-1">Select a conversation to view its artifacts.</p>
      </div>
    )
  }

  if (selected && previewKind) {
    const activeKind = resolvedKind ?? previewKind
    const canToggleCode = activeKind === 'html' || activeKind === 'markdown' || activeKind === 'csv'
    return (
      <div className="flex h-full flex-col space-y-3">
        <div className="flex items-center justify-between gap-1.5 border-b border-border pb-2">
          <button
            type="button"
            onClick={() => setSelectedId(null)}
            className="inline-flex min-w-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            <span className="truncate">{selected.name}</span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {canToggleCode && (
              <button
                type="button"
                onClick={() => setViewMode((m) => (m === 'preview' ? 'code' : 'preview'))}
                title={viewMode === 'preview' ? 'View source' : 'View preview'}
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {viewMode === 'preview' ? (
                  <Code2 className="size-3.5" />
                ) : (
                  <Eye className="size-3.5" />
                )}
              </button>
            )}
            {previewText != null && (
              <button
                type="button"
                onClick={handleCopy}
                title="Copy content"
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {copied ? (
                  <Check className="size-3.5 text-emerald-500" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleDownload()}
              title="Download"
              className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Download className="size-3.5" />
            </button>
            {officeViewerUrl && (
              <button
                type="button"
                onClick={() => onOpenExternalUrl(officeViewerUrl)}
                title="Open Office preview in browser"
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="size-3.5" />
              </button>
            )}
          </div>
        </div>

        {downloadError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-destructive">
            {downloadError}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto">
          {previewLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Loading preview…</span>
            </div>
          ) : previewError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive">
              {previewError}
            </div>
          ) : (resolvedKind ?? previewKind) === 'image' && previewBlobUrl ? (
            <div className="flex justify-center rounded-md border border-border bg-card p-2">
              <img
                src={previewBlobUrl}
                alt={selected.name}
                className="max-h-[480px] max-w-full rounded object-contain"
              />
            </div>
          ) : (resolvedKind ?? previewKind) === 'video' && previewBlobUrl ? (
            <video
              controls
              src={previewBlobUrl}
              className="max-h-[480px] w-full rounded-md border border-border bg-black"
            />
          ) : (resolvedKind ?? previewKind) === 'audio' && previewBlobUrl ? (
            <div className="rounded-md border border-border bg-card p-4">
              <audio controls src={previewBlobUrl} className="w-full" />
            </div>
          ) : (resolvedKind ?? previewKind) === 'pdf' && previewPdfUrl ? (
            <iframe
              title={selected.name}
              src={previewPdfUrl}
              className="h-[520px] w-full rounded-md border border-border bg-white"
            />
          ) : (resolvedKind ?? previewKind) === 'office' && officeViewerUrl ? (
            <iframe
              title={selected.name}
              src={officeViewerUrl}
              className="h-[520px] w-full rounded-md border border-border bg-white"
            />
          ) : (resolvedKind ?? previewKind) === 'html' &&
            previewText != null &&
            viewMode === 'preview' ? (
            previewHtmlUrl ? (
              <iframe
                title={selected.name}
                sandbox="allow-scripts"
                src={previewHtmlUrl}
                className="h-[480px] w-full rounded-md border border-border bg-white"
              />
            ) : (
              <iframe
                title={selected.name}
                sandbox="allow-scripts"
                srcDoc={wrapSandboxedHtml(previewText)}
                className="h-[480px] w-full rounded-md border border-border bg-white"
              />
            )
          ) : (resolvedKind ?? previewKind) === 'markdown' &&
            previewText != null &&
            viewMode === 'preview' ? (
            <div className="rounded-md border border-border bg-card p-3">
              <MarkdownContent
                content={previewText}
                onOpenExternal={onOpenExternalUrl}
                baseUrl={baseUrl}
                apiClient={apiClient}
              />
            </div>
          ) : (resolvedKind ?? previewKind) === 'csv' &&
            previewText != null &&
            viewMode === 'preview' ? (
            (() => {
              const rows = parseCsvRows(previewText)
              if (rows.length === 0) return null
              const [header, ...body] = rows
              return (
                <div className="max-h-[480px] overflow-auto rounded-md border border-border bg-card">
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead className="sticky top-0 bg-muted/80 font-medium text-foreground">
                      <tr>
                        {header.map((cell, idx) => (
                          <th
                            key={idx}
                            className="border-b border-border px-2 py-1.5 whitespace-nowrap"
                          >
                            {cell}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {body.map((r, rIdx) => (
                        <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
                          {header.map((_, cIdx) => (
                            <td
                              key={cIdx}
                              className="px-2 py-1 text-foreground/90 whitespace-nowrap"
                            >
                              {r[cIdx] ?? ''}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            })()
          ) : previewText != null ? (
            <pre className="overflow-auto rounded-md border border-border bg-card p-3 font-mono text-[11px] leading-relaxed text-foreground">
              {previewText}
            </pre>
          ) : (
            <div className="space-y-2 rounded-md border border-border bg-card p-4 text-center">
              <p className="font-medium text-foreground">{selected.name}</p>
              <p className="text-[11px] text-muted-foreground">
                {selected.mime_type || selected.artifact_type} · v{selected.version}
              </p>
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleDownload()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Download className="size-3.5" />
                  <span>{t(locale, 'downloadFile')}</span>
                </button>
                {officeViewerUrl && (
                  <button
                    type="button"
                    onClick={() => onOpenExternalUrl(officeViewerUrl)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    <ExternalLink className="size-3.5" />
                    <span>Open Preview</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          Conversation Artifacts ({artifacts.length})
        </span>
        <button
          type="button"
          onClick={fetchList}
          disabled={loading}
          aria-label="Refresh artifacts"
          className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
        >
          <RefreshCw className={`size-3 ${loading ? 'animate-spin' : ''}`} />
          <span>{t(locale, 'refresh')}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-destructive">
          {error}
        </div>
      )}

      {loading && artifacts.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>{t(locale, 'loadingArtifacts')}</span>
        </div>
      ) : artifacts.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-14 text-center text-muted-foreground">
          <FileCode2 className="mb-2 size-5" />
          <p className="font-medium text-foreground">{t(locale, 'noArtifacts')}</p>
          <p className="mt-1">{t(locale, 'noArtifactsDesc')}</p>
        </div>
      ) : (
        <div className="space-y-1.5">
          {artifacts.map((art) => {
            const kind = classifyArtifact(art)
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => setSelectedId(art.id)}
                className="flex w-full items-center gap-2.5 rounded-md border border-border bg-card px-2.5 py-2 text-left transition-colors hover:bg-muted"
              >
                {artifactIcon(kind)}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">{art.name}</div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {art.artifact_type} · v{art.version}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
