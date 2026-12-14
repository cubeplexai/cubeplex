import { useCallback, useEffect, useState } from 'react'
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
import { needsAuthenticatedFetch, resolveServerMediaUrl } from '../lib/avatar'
import { MarkdownContent } from './MarkdownContent'

interface ArtifactsPanelProps {
  apiClient: ApiClient | null
  baseUrl: string
  conversationId: string | null
  refreshKey: number
  onOpenExternalUrl: (url: string) => void
}

type PreviewKind = 'image' | 'html' | 'markdown' | 'code' | 'other'

function classifyArtifact(artifact: Artifact): PreviewKind {
  const mime = (artifact.mime_type ?? '').toLowerCase()
  const name = (artifact.name || artifact.path || '').toLowerCase()
  if (artifact.artifact_type === 'image' || mime.startsWith('image/')) return 'image'
  if (
    artifact.artifact_type === 'website' ||
    mime === 'text/html' ||
    name.endsWith('.html') ||
    name.endsWith('.htm')
  ) {
    return 'html'
  }
  if (isMarkdownArtifact(artifact)) return 'markdown'
  if (
    artifact.artifact_type === 'code' ||
    artifact.artifact_type === 'data' ||
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('xml') ||
    /\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|css|scss|json|yaml|yml|toml|sh|sql|txt|csv|svg)$/i.test(
      name,
    )
  ) {
    return 'code'
  }
  return 'other'
}

function artifactIcon(kind: PreviewKind) {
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
  onOpenExternalUrl,
}: ArtifactsPanelProps) {
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewText, setPreviewText] = useState<string | null>(null)
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const [viewerUrl, setViewerUrl] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview')
  const [copied, setCopied] = useState(false)

  const fetchList = useCallback(() => {
    if (!apiClient || !conversationId) {
      setArtifacts([])
      setSelectedId(null)
      return
    }
    setLoading(true)
    setError(null)
    void listArtifacts(apiClient, conversationId)
      .then((list) => {
        setArtifacts(list)
        setSelectedId((prev) => (prev && list.some((a) => a.id === prev) ? prev : null))
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'Failed to load artifacts')
      })
      .finally(() => setLoading(false))
  }, [apiClient, conversationId])

  useEffect(() => {
    fetchList()
  }, [fetchList, refreshKey])

  const selected = artifacts.find((a) => a.id === selectedId) ?? null
  const previewKind = selected ? classifyArtifact(selected) : null

  useEffect(() => {
    if (!apiClient || !conversationId || !selected || !previewKind) {
      setPreviewText(null)
      setPreviewBlobUrl(null)
      setDownloadUrl(null)
      setViewerUrl(null)
      setPreviewError(null)
      return
    }

    let cancelled = false
    let createdBlobUrl: string | null = null
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewText(null)
    setPreviewBlobUrl(null)
    setViewMode('preview')

    void (async () => {
      try {
        const token = await requestPreviewToken(
          apiClient,
          conversationId,
          selected.id,
          selected.version,
        )
        if (cancelled) return
        const resolvedDownload = resolveServerMediaUrl(token.download_url, baseUrl)
        const resolvedViewer = resolveServerMediaUrl(token.viewer_url, baseUrl)
        setDownloadUrl(resolvedDownload)
        setViewerUrl(resolvedViewer)

        if (!resolvedDownload || previewKind === 'other') {
          return
        }

        const headers =
          needsAuthenticatedFetch(resolvedDownload, baseUrl) &&
          typeof apiClient.getRequestHeaders === 'function'
            ? await apiClient.getRequestHeaders('GET')
            : {}
        const res = await fetch(resolvedDownload, { headers })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        if (cancelled) return

        if (previewKind === 'image') {
          const blob = await res.blob()
          if (cancelled) return
          createdBlobUrl = URL.createObjectURL(blob)
          setPreviewBlobUrl(createdBlobUrl)
        } else {
          const text = await res.text()
          if (cancelled) return
          setPreviewText(text)
        }
      } catch (err) {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? err.message : 'Failed to load preview')
        }
      } finally {
        if (!cancelled) setPreviewLoading(false)
      }
    })()

    return () => {
      cancelled = true
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl)
    }
  }, [apiClient, baseUrl, conversationId, selected, previewKind])

  const handleDownload = async () => {
    if (!selected || !downloadUrl) return
    try {
      const headers =
        apiClient &&
        needsAuthenticatedFetch(downloadUrl, baseUrl) &&
        typeof apiClient.getRequestHeaders === 'function'
          ? await apiClient.getRequestHeaders('GET')
          : {}
      const res = await fetch(downloadUrl, { headers })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = selected.name || 'artifact'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch {
      onOpenExternalUrl(downloadUrl)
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
    const canToggleCode = previewKind === 'html' || previewKind === 'markdown'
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
            {downloadUrl && (
              <button
                type="button"
                onClick={() => void handleDownload()}
                title="Download"
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Download className="size-3.5" />
              </button>
            )}
            {viewerUrl && (
              <button
                type="button"
                onClick={() => onOpenExternalUrl(viewerUrl)}
                title="Open in browser"
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="size-3.5" />
              </button>
            )}
          </div>
        </div>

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
          ) : previewKind === 'image' && previewBlobUrl ? (
            <div className="flex justify-center rounded-md border border-border bg-card p-2">
              <img
                src={previewBlobUrl}
                alt={selected.name}
                className="max-h-[480px] max-w-full rounded object-contain"
              />
            </div>
          ) : previewKind === 'html' && previewText != null && viewMode === 'preview' ? (
            <iframe
              title={selected.name}
              sandbox="allow-scripts"
              srcDoc={previewText}
              className="h-[480px] w-full rounded-md border border-border bg-white"
            />
          ) : previewKind === 'markdown' && previewText != null && viewMode === 'preview' ? (
            <div className="rounded-md border border-border bg-card p-3">
              <MarkdownContent content={previewText} onOpenExternal={onOpenExternalUrl} />
            </div>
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
              {downloadUrl && (
                <button
                  type="button"
                  onClick={() => void handleDownload()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Download className="size-3.5" />
                  <span>Download file</span>
                </button>
              )}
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
          <span>Refresh</span>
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
          <span>Loading artifacts…</span>
        </div>
      ) : artifacts.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-14 text-center text-muted-foreground">
          <FileCode2 className="mb-2 size-5" />
          <p className="font-medium text-foreground">No artifacts yet</p>
          <p className="mt-1">Files and previews created during this conversation appear here.</p>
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
