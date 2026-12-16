import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  Globe,
  Hand,
  Loader2,
  RefreshCw,
  Terminal,
} from 'lucide-react'
import type { ApiClient } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import {
  classifyFileByNameAndMime,
  parseCsvRows,
  resolveServerPanelUrl,
  type DesktopPreviewKind,
} from '../lib/filePreviewHelpers'
import { DesktopPdfPreview } from './DesktopPdfPreview'
import { MarkdownContent } from './MarkdownContent'

export type CloudSandboxTab = 'files' | 'browser' | 'terminal'

export interface SandboxFileEntry {
  name: string
  path: string
  is_dir: boolean
  size?: number | null
}

export interface CloudSandboxPanelProps {
  apiClient: ApiClient | null
  baseUrl: string
  workspaceId: string | null
  conversationId: string | null
  initialTab?: CloudSandboxTab
  refreshKey?: number
  locale?: DesktopLocale
  onOpenExternalUrl: (url: string) => void
}

const KEEPALIVE_MS = 30_000

const COPY = {
  en: {
    filesTab: 'Files',
    browserTab: 'Browser',
    terminalTab: 'Terminal',
    refresh: 'Refresh',
    upDir: 'Up',
    backToFiles: 'Back to files',
    loadingFiles: 'Loading sandbox files…',
    loadingPreview: 'Loading file preview…',
    emptyDir: 'This directory is empty.',
    noSandboxTitle: 'Cloud sandbox is not active yet',
    noSandboxDesc:
      'Send a message in Cloud mode that uses files, browser, or shell tools to start a sandbox container.',
    previewFailed: 'Failed to load file preview.',
    fileTooLarge: 'File is too large to preview inline.',
    unsupportedPreview: 'Inline preview is not available for this file type.',
    download: 'Download',
    preview: 'Preview',
    source: 'Source',
    openInWeb: 'Open in Web',
    browserConnecting: 'Starting sandbox browser…',
    browserUnavailable: 'Sandbox browser is not available for this session.',
    browserWatchOnly: 'Watch only',
    browserTakeover: 'Take over',
    terminalConnecting: 'Starting sandbox terminal…',
    terminalUnavailable: 'Sandbox terminal is not available for this session.',
    terminalDisconnected: 'Terminal session disconnected.',
    reconnect: 'Reconnect',
    retry: 'Retry',
  },
  zh: {
    filesTab: '文件',
    browserTab: '浏览器',
    terminalTab: '终端',
    refresh: '刷新',
    upDir: '上一级',
    backToFiles: '返回文件列表',
    loadingFiles: '正在加载沙箱文件…',
    loadingPreview: '正在加载文件预览…',
    emptyDir: '当前目录为空。',
    noSandboxTitle: '云端沙箱尚未启动',
    noSandboxDesc: '在云端模式下发送涉及文件、浏览器或命令行工具的消息后，沙箱容器将自动启动。',
    previewFailed: '加载文件预览失败。',
    fileTooLarge: '文件过大，无法在线预览。',
    unsupportedPreview: '暂不支持在线预览此文件类型，请下载查看。',
    download: '下载',
    preview: '预览',
    source: '源码',
    openInWeb: '在网页版中打开',
    browserConnecting: '正在启动沙箱浏览器…',
    browserUnavailable: '当前会话暂不可用沙箱浏览器。',
    browserWatchOnly: '仅观看',
    browserTakeover: '接管操作',
    terminalConnecting: '正在启动沙箱终端…',
    terminalUnavailable: '当前会话暂不可用沙箱终端。',
    terminalDisconnected: '终端会话已断开。',
    reconnect: '重新连接',
    retry: '重试',
  },
} as const

function buildWebConversationUrl(
  baseUrl: string,
  workspaceId: string | null,
  conversationId: string | null,
): string | null {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  if (!cleanBase) return null
  if (workspaceId && conversationId) {
    return `${cleanBase}/ws/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(conversationId)}`
  }
  return cleanBase
}

function parentPathOf(currentPath: string | null): string | null {
  if (!currentPath) return null
  const normalized = currentPath.replace(/\/+$/, '')
  if (!normalized || normalized === '.' || normalized === '/' || normalized === '/workspace') {
    return null
  }
  const idx = normalized.lastIndexOf('/')
  if (idx <= 0) return null
  const parent = normalized.slice(0, idx)
  return parent === '/workspace' ? null : parent
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function fileEntryIcon(name: string) {
  const kind = classifyFileByNameAndMime(name)
  if (kind === 'image') return <FileImage className="size-3.5 shrink-0 text-primary" />
  if (kind === 'code' || kind === 'html') {
    return <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
  }
  return <FileText className="size-3.5 shrink-0 text-muted-foreground" />
}

function CsvTablePreview({ text }: { text: string }) {
  const rows = useMemo(() => parseCsvRows(text), [text])
  if (rows.length === 0) return null
  const [header, ...body] = rows
  return (
    <div className="max-h-96 overflow-auto rounded-md border border-border bg-card">
      <table className="w-full border-collapse text-left text-[11px]">
        <thead className="sticky top-0 bg-muted/80 font-medium text-foreground">
          <tr>
            {header.map((cell, idx) => (
              <th key={idx} className="border-b border-border px-2 py-1.5 whitespace-nowrap">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, rIdx) => (
            <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
              {header.map((_, cIdx) => (
                <td key={cIdx} className="px-2 py-1 text-foreground/90 whitespace-nowrap">
                  {r[cIdx] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function CloudSandboxPanel({
  apiClient,
  baseUrl,
  workspaceId,
  conversationId,
  initialTab = 'files',
  refreshKey = 0,
  locale = 'en',
  onOpenExternalUrl,
}: CloudSandboxPanelProps) {
  const copy = COPY[locale] ?? COPY.en
  const [subTab, setSubTab] = useState<CloudSandboxTab>(initialTab)
  const [currentPath, setCurrentPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<SandboxFileEntry[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [sandboxUnavailable, setSandboxUnavailable] = useState(false)
  const [filesError, setFilesError] = useState<string | null>(null)

  const [selectedFile, setSelectedFile] = useState<SandboxFileEntry | null>(null)
  const [previewKind, setPreviewKind] = useState<DesktopPreviewKind>('other')
  const [previewText, setPreviewText] = useState<string | null>(null)
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null)
  const [previewPdfBytes, setPreviewPdfBytes] = useState<Uint8Array | null>(null)
  const [previewFrameUrl, setPreviewFrameUrl] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [copied, setCopied] = useState(false)

  // Live Browser tab state
  const [browserUrl, setBrowserUrl] = useState<string | null>(null)
  const [browserLoading, setBrowserLoading] = useState(false)
  const [browserError, setBrowserError] = useState<string | null>(null)
  const [browserTakeover, setBrowserTakeover] = useState(false)
  const [browserFrameKey, setBrowserFrameKey] = useState(0)

  // Terminal tab state
  const [terminalUrl, setTerminalUrl] = useState<string | null>(null)
  const [terminalLoading, setTerminalLoading] = useState(false)
  const [terminalError, setTerminalError] = useState<string | null>(null)
  const [terminalDisconnected, setTerminalDisconnected] = useState(false)
  const [terminalFrameKey, setTerminalFrameKey] = useState(0)

  const filesReqIdRef = useRef(0)
  const previewReqIdRef = useRef(0)
  const activeBlobRef = useRef<string | null>(null)

  const webUrl = buildWebConversationUrl(baseUrl, workspaceId, conversationId)

  const revokePreviewBlob = useCallback(() => {
    if (activeBlobRef.current) {
      URL.revokeObjectURL(activeBlobRef.current)
      activeBlobRef.current = null
    }
  }, [])

  useEffect(() => () => revokePreviewBlob(), [revokePreviewBlob])

  const loadFiles = useCallback(
    async (targetPath: string | null) => {
      const reqId = ++filesReqIdRef.current
      if (!apiClient || !workspaceId) {
        setEntries([])
        setSandboxUnavailable(true)
        setFilesError(null)
        return
      }
      setFilesLoading(true)
      setSandboxUnavailable(false)
      setFilesError(null)
      try {
        const params = new URLSearchParams()
        if (targetPath) params.set('path', targetPath)
        if (conversationId) params.set('conversation_id', conversationId)
        const qs = params.toString()
        const res = await apiClient.get(`/api/v1/sandbox/files${qs ? `?${qs}` : ''}`)
        if (filesReqIdRef.current !== reqId) return
        if (!res.ok) {
          setEntries([])
          if (res.status === 404 || res.status === 501 || res.status === 503) {
            setSandboxUnavailable(true)
          } else {
            setFilesError(`HTTP ${res.status}`)
          }
          return
        }
        const data = (await res.json()) as SandboxFileEntry[]
        if (filesReqIdRef.current !== reqId) return
        const sorted = [...data].sort((a, b) => {
          if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        setEntries(sorted)
      } catch {
        if (filesReqIdRef.current !== reqId) return
        setEntries([])
        setSandboxUnavailable(true)
      } finally {
        if (filesReqIdRef.current === reqId) setFilesLoading(false)
      }
    },
    [apiClient, workspaceId, conversationId],
  )

  useEffect(() => {
    setCurrentPath(null)
    setSelectedFile(null)
    revokePreviewBlob()
    setPreviewText(null)
    setPreviewBlobUrl(null)
    setPreviewPdfBytes(null)
    setPreviewFrameUrl(null)
    setPreviewError(null)
    setBrowserUrl(null)
    setBrowserError(null)
    setBrowserTakeover(false)
    setTerminalUrl(null)
    setTerminalError(null)
    setTerminalDisconnected(false)
  }, [conversationId, workspaceId, revokePreviewBlob])

  useEffect(() => {
    if (subTab === 'files') {
      void loadFiles(currentPath)
    }
  }, [subTab, currentPath, refreshKey, loadFiles])

  const openFilePreview = useCallback(
    async (entry: SandboxFileEntry) => {
      if (!apiClient || !workspaceId) return
      const reqId = ++previewReqIdRef.current
      revokePreviewBlob()
      const kind = classifyFileByNameAndMime(entry.name)
      setSelectedFile(entry)
      setPreviewKind(kind)
      setPreviewText(null)
      setPreviewBlobUrl(null)
      setPreviewFrameUrl(null)
      setPreviewError(null)
      setViewMode('preview')
      setPreviewLoading(true)

      const convQs = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : ''

      try {
        if (kind === 'office') {
          const res = await apiClient.post(
            `/api/v1/sandbox/files/preview-token?path=${encodeURIComponent(entry.path)}${convQs}`,
            undefined,
          )
          if (previewReqIdRef.current !== reqId) return
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = (await res.json()) as { viewer_url: string }
          const msLocale = locale === 'zh' ? 'zh-CN' : 'en-US'
          setPreviewFrameUrl(`${data.viewer_url}&ui=${msLocale}`)
          return
        }

        if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
          const res = await apiClient.fetchRaw(
            `/api/v1/sandbox/files/download?path=${encodeURIComponent(entry.path)}${convQs}&inline=1`,
            { method: 'GET', cache: 'no-store' },
          )
          if (previewReqIdRef.current !== reqId) return
          if (res.status === 413) {
            setPreviewError(copy.fileTooLarge)
            return
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          if (kind === 'pdf') {
            const buf = new Uint8Array(await res.arrayBuffer())
            if (previewReqIdRef.current !== reqId) return
            setPreviewPdfBytes(buf)
            return
          }
          const blob = await res.blob()
          if (previewReqIdRef.current !== reqId) return
          const blobUrl = URL.createObjectURL(blob)
          activeBlobRef.current = blobUrl
          setPreviewBlobUrl(blobUrl)
          return
        }

        if (kind === 'other') {
          setPreviewError(copy.unsupportedPreview)
          return
        }

        const res = await apiClient.get(
          `/api/v1/sandbox/files/content?path=${encodeURIComponent(entry.path)}${convQs}`,
        )
        if (previewReqIdRef.current !== reqId) return
        if (res.status === 413) {
          setPreviewError(copy.fileTooLarge)
          return
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as { content: string; mime_type?: string }
        if (previewReqIdRef.current !== reqId) return
        setPreviewText(data.content ?? '')
        if (kind === 'html' && window.cubeplexDesktop?.preview?.registerHtml) {
          const htmlUrl = await window.cubeplexDesktop.preview.registerHtml(data.content ?? '')
          if (previewReqIdRef.current !== reqId) return
          setPreviewFrameUrl(htmlUrl)
        }
      } catch {
        if (previewReqIdRef.current === reqId) {
          setPreviewError(copy.previewFailed)
        }
      } finally {
        if (previewReqIdRef.current === reqId) setPreviewLoading(false)
      }
    },
    [
      apiClient,
      workspaceId,
      conversationId,
      locale,
      copy.fileTooLarge,
      copy.previewFailed,
      copy.unsupportedPreview,
      revokePreviewBlob,
    ],
  )

  const handleDownloadFile = useCallback(
    async (entry: SandboxFileEntry) => {
      if (!apiClient || !workspaceId) return
      const convQs = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : ''
      try {
        const res = await apiClient.fetchRaw(
          `/api/v1/sandbox/files/download?path=${encodeURIComponent(entry.path)}${convQs}`,
          { method: 'GET', cache: 'no-store' },
        )
        if (!res.ok) return
        const blob = await res.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = entry.name
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      } catch {
        // Ignore download failure
      }
    },
    [apiClient, workspaceId, conversationId],
  )

  // Fetch Browser Live View URL
  const fetchBrowserUrl = useCallback(async () => {
    if (!apiClient || !workspaceId) {
      setBrowserUrl(null)
      setBrowserError(copy.browserUnavailable)
      return
    }
    setBrowserLoading(true)
    setBrowserError(null)
    try {
      const convQs = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : ''
      const res = await apiClient.get(`/api/v1/browser/live-view${convQs}`)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = (await res.json()) as { url?: string }
      if (!data.url) throw new Error('Missing live-view URL')
      setBrowserUrl(resolveServerPanelUrl(data.url, baseUrl))
    } catch {
      setBrowserUrl(null)
      setBrowserError(copy.browserUnavailable)
    } finally {
      setBrowserLoading(false)
    }
  }, [apiClient, workspaceId, conversationId, baseUrl, copy.browserUnavailable])

  useEffect(() => {
    if (subTab === 'browser' && !browserUrl && !browserLoading) {
      void fetchBrowserUrl()
    }
  }, [subTab, browserUrl, browserLoading, fetchBrowserUrl])

  // Fetch Terminal URL
  const fetchTerminalUrl = useCallback(async () => {
    if (!apiClient || !workspaceId) {
      setTerminalUrl(null)
      setTerminalError(copy.terminalUnavailable)
      return
    }
    setTerminalLoading(true)
    setTerminalError(null)
    setTerminalDisconnected(false)
    try {
      const convQs = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : ''
      const res = await apiClient.get(`/api/v1/sandbox/terminal${convQs}`)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = (await res.json()) as { url?: string }
      if (!data.url) throw new Error('Missing terminal URL')
      setTerminalUrl(resolveServerPanelUrl(data.url, baseUrl))
    } catch {
      setTerminalUrl(null)
      setTerminalError(copy.terminalUnavailable)
    } finally {
      setTerminalLoading(false)
    }
  }, [apiClient, workspaceId, conversationId, baseUrl, copy.terminalUnavailable])

  useEffect(() => {
    if (subTab === 'terminal' && !terminalUrl && !terminalLoading) {
      void fetchTerminalUrl()
    }
  }, [subTab, terminalUrl, terminalLoading, fetchTerminalUrl])

  // Keepalive ping while Browser or Terminal iframe is active
  useEffect(() => {
    const activeUrl = subTab === 'browser' ? browserUrl : subTab === 'terminal' ? terminalUrl : null
    if (!activeUrl || !apiClient || !workspaceId) return
    let cancelled = false
    const convQs = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : ''
    const ping = async () => {
      try {
        const res = await apiClient.post(`/api/v1/browser/keepalive${convQs}`, undefined)
        if (!cancelled && res.status === 404 && subTab === 'terminal') {
          setTerminalDisconnected(true)
        }
      } catch {
        // Ignore transient network errors
      }
    }
    const id = setInterval(() => void ping(), KEEPALIVE_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [subTab, browserUrl, terminalUrl, apiClient, workspaceId, conversationId])

  const hasSourceToggle =
    (previewKind === 'html' || previewKind === 'markdown' || previewKind === 'csv') &&
    previewText !== null

  return (
    <div className="flex h-full min-h-0 flex-col space-y-3 text-xs">
      {/* Symmetrical 3-tab selector: Files | Browser | Terminal */}
      <div className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5">
        <button
          type="button"
          onClick={() => setSubTab('files')}
          className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            subTab === 'files'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {copy.filesTab}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('browser')}
          className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            subTab === 'browser'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {copy.browserTab}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('terminal')}
          className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            subTab === 'terminal'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {copy.terminalTab}
        </button>
      </div>

      {subTab === 'files' ? (
        selectedFile ? (
          <div className="flex min-h-0 flex-1 flex-col space-y-2">
            <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border pb-1.5">
              <button
                type="button"
                onClick={() => {
                  revokePreviewBlob()
                  setSelectedFile(null)
                  setPreviewText(null)
                  setPreviewBlobUrl(null)
                  setPreviewPdfBytes(null)
                  setPreviewFrameUrl(null)
                  setPreviewError(null)
                }}
                className="inline-flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-3.5 shrink-0" />
                <span className="truncate">{selectedFile.name}</span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                {hasSourceToggle && (
                  <button
                    type="button"
                    onClick={() => setViewMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                    className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {viewMode === 'preview' ? (
                      <>
                        <Code2 className="size-3" />
                        <span>{copy.source}</span>
                      </>
                    ) : (
                      <>
                        <Eye className="size-3" />
                        <span>{copy.preview}</span>
                      </>
                    )}
                  </button>
                )}
                {previewText !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(previewText)
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1500)
                    }}
                    aria-label="Copy"
                    className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {copied ? (
                      <Check className="size-3 text-emerald-500" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleDownloadFile(selectedFile)}
                  title={copy.download}
                  aria-label={copy.download}
                  className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Download className="size-3.5" />
                </button>
              </div>
            </div>

            {previewLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>{copy.loadingPreview}</span>
              </div>
            ) : previewError ? (
              <div className="space-y-2 rounded-md border border-border bg-card p-3 text-muted-foreground">
                <p>{previewError}</p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleDownloadFile(selectedFile)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                  >
                    <Download className="size-3" />
                    <span>{copy.download}</span>
                  </button>
                  {webUrl && (
                    <button
                      type="button"
                      onClick={() => onOpenExternalUrl(webUrl)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      <ExternalLink className="size-3" />
                      <span>{copy.openInWeb}</span>
                    </button>
                  )}
                </div>
              </div>
            ) : previewKind === 'image' && previewBlobUrl ? (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-md border border-border bg-sunken p-2">
                <img
                  src={previewBlobUrl}
                  alt={selectedFile.name}
                  className="max-h-96 max-w-full rounded object-contain"
                />
              </div>
            ) : previewKind === 'video' && previewBlobUrl ? (
              <video
                controls
                src={previewBlobUrl}
                className="max-h-96 w-full rounded-md border border-border bg-black"
              />
            ) : previewKind === 'audio' && previewBlobUrl ? (
              <div className="rounded-md border border-border bg-card p-4">
                <audio controls src={previewBlobUrl} className="w-full" />
              </div>
            ) : previewKind === 'pdf' && previewPdfBytes ? (
              <DesktopPdfPreview data={previewPdfBytes} locale={locale} />
            ) : previewKind === 'office' && previewFrameUrl ? (
              <iframe
                title={selectedFile.name}
                src={previewFrameUrl}
                className="min-h-[420px] w-full flex-1 rounded-md border border-border bg-white"
              />
            ) : previewKind === 'html' && viewMode === 'preview' && previewFrameUrl ? (
              <iframe
                title={selectedFile.name}
                sandbox="allow-scripts"
                src={previewFrameUrl}
                className="min-h-[360px] w-full flex-1 rounded-md border border-border bg-white"
              />
            ) : previewKind === 'markdown' && viewMode === 'preview' && previewText !== null ? (
              <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-card p-3">
                <MarkdownContent content={previewText} />
              </div>
            ) : previewKind === 'csv' && viewMode === 'preview' && previewText !== null ? (
              <CsvTablePreview text={previewText} />
            ) : (
              <pre className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-sunken p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {previewText ?? ''}
              </pre>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-1.5 rounded-md border border-border bg-card px-2 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {currentPath !== null && (
                  <button
                    type="button"
                    onClick={() => setCurrentPath(parentPathOf(currentPath))}
                    aria-label={copy.upDir}
                    className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <ArrowUp className="size-3" />
                  </button>
                )}
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  {currentPath ?? '/workspace'}
                </span>
              </div>
              <button
                type="button"
                disabled={filesLoading}
                onClick={() => void loadFiles(currentPath)}
                aria-label={copy.refresh}
                className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={`size-3 ${filesLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {filesLoading && entries.length === 0 ? (
              <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-card px-3 py-6 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>{copy.loadingFiles}</span>
              </div>
            ) : sandboxUnavailable ? (
              <div className="space-y-2.5 rounded-md border border-dashed border-border bg-card p-3">
                <div className="font-medium text-foreground">{copy.noSandboxTitle}</div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {copy.noSandboxDesc}
                </p>
                {webUrl && (
                  <button
                    type="button"
                    onClick={() => onOpenExternalUrl(webUrl)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    <ExternalLink className="size-3.5" />
                    <span>{copy.openInWeb}</span>
                  </button>
                )}
              </div>
            ) : filesError ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-destructive">
                {copy.previewFailed} ({filesError})
              </div>
            ) : entries.length === 0 ? (
              <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-muted-foreground">
                {copy.emptyDir}
              </div>
            ) : (
              <div className="space-y-1">
                {entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      if (entry.is_dir) {
                        setCurrentPath(entry.path)
                      } else {
                        void openFilePreview(entry)
                      }
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-muted/60"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.is_dir ? (
                        <Folder className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        fileEntryIcon(entry.name)
                      )}
                      <span className="truncate font-mono text-[11px] text-foreground">
                        {entry.name}
                      </span>
                    </div>
                    {!entry.is_dir && typeof entry.size === 'number' && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {formatFileSize(entry.size)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      ) : subTab === 'browser' ? (
        <div className="flex min-h-0 flex-1 flex-col space-y-2">
          <div className="flex shrink-0 items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <Globe className="size-3.5 text-primary" />
              <span className="font-medium text-foreground">{copy.browserTab}</span>
            </div>
            <div className="flex items-center gap-1">
              {browserUrl && (
                <button
                  type="button"
                  onClick={() => setBrowserTakeover((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                    browserTakeover
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {browserTakeover ? <Hand className="size-3" /> : <Eye className="size-3" />}
                  <span>{browserTakeover ? copy.browserTakeover : copy.browserWatchOnly}</span>
                </button>
              )}
              <button
                type="button"
                disabled={browserLoading}
                onClick={() => {
                  setBrowserTakeover(false)
                  setBrowserFrameKey((k) => k + 1)
                  void fetchBrowserUrl()
                }}
                aria-label={copy.refresh}
                className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={`size-3 ${browserLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {browserLoading && !browserUrl ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card p-6 text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              <span>{copy.browserConnecting}</span>
            </div>
          ) : browserUrl ? (
            <div className="relative min-h-[340px] flex-1 overflow-hidden rounded-lg border border-border bg-black">
              <iframe
                key={`${browserUrl}-${browserFrameKey}`}
                title="Sandbox Browser Live View"
                src={browserUrl}
                allow="clipboard-read; clipboard-write; fullscreen"
                className="h-full w-full border-0"
                {...(!browserTakeover ? { tabIndex: -1 } : {})}
              />
              {!browserTakeover && (
                <div
                  className="absolute inset-0 z-10 cursor-default bg-transparent"
                  aria-hidden="true"
                />
              )}
            </div>
          ) : (
            <div className="space-y-3 rounded-lg border border-border bg-card p-4">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {browserError || copy.browserUnavailable}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void fetchBrowserUrl()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                >
                  <RefreshCw className="size-3" />
                  <span>{copy.retry}</span>
                </button>
                {webUrl && (
                  <button
                    type="button"
                    onClick={() => onOpenExternalUrl(webUrl)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <ExternalLink className="size-3" />
                    <span>{copy.openInWeb}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col space-y-2">
          <div className="flex shrink-0 items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <Terminal className="size-3.5 text-primary" />
              <span className="font-medium text-foreground">{copy.terminalTab}</span>
            </div>
            <button
              type="button"
              disabled={terminalLoading}
              onClick={() => {
                setTerminalDisconnected(false)
                setTerminalFrameKey((k) => k + 1)
                void fetchTerminalUrl()
              }}
              aria-label={copy.refresh}
              className="grid size-6 place-items-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw className={`size-3 ${terminalLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {terminalLoading && !terminalUrl ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-black p-6 text-white/70">
              <Loader2 className="size-4 animate-spin" />
              <span>{copy.terminalConnecting}</span>
            </div>
          ) : terminalDisconnected ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-border bg-black p-6 text-white/80">
              <p>{copy.terminalDisconnected}</p>
              <button
                type="button"
                onClick={() => {
                  setTerminalDisconnected(false)
                  setTerminalFrameKey((k) => k + 1)
                  void fetchTerminalUrl()
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/20 bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/20"
              >
                <RefreshCw className="size-3" />
                <span>{copy.reconnect}</span>
              </button>
            </div>
          ) : terminalUrl ? (
            <div className="min-h-[380px] flex-1 overflow-hidden rounded-lg border border-border bg-black">
              <iframe
                key={`${terminalUrl}-${terminalFrameKey}`}
                title="Sandbox Terminal"
                src={terminalUrl}
                allow="fullscreen; clipboard-read; clipboard-write"
                className="h-full w-full border-0"
              />
            </div>
          ) : (
            <div className="space-y-3 rounded-lg border border-border bg-card p-4">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {terminalError || copy.terminalUnavailable}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void fetchTerminalUrl()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                >
                  <RefreshCw className="size-3" />
                  <span>{copy.retry}</span>
                </button>
                {webUrl && (
                  <button
                    type="button"
                    onClick={() => onOpenExternalUrl(webUrl)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <ExternalLink className="size-3" />
                    <span>{copy.openInWeb}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
