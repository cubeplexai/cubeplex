import { useCallback, useEffect, useState } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  Globe,
  Loader2,
  RefreshCw,
  Terminal,
} from 'lucide-react'
import type { ApiClient } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'

export type CloudSandboxTab = 'files' | 'browser' | 'terminal'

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

interface SandboxFileEntry {
  path: string
  name: string
  is_dir: boolean
  size: number
  modified_at: string
}

interface SandboxFileContent {
  content: string
  mime_type: string
}

const COPY = {
  en: {
    filesTab: 'Files',
    browserTab: 'Browser',
    terminalTab: 'Terminal',
    refresh: 'Refresh',
    upDir: 'Parent folder',
    backToFiles: 'Back to files',
    loadingFiles: 'Loading workspace files…',
    loadingPreview: 'Loading file preview…',
    emptyDir: 'This directory is empty.',
    noSandboxTitle: 'No active Cloud Sandbox',
    noSandboxDesc:
      'Start a Cloud Sandbox turn or open the conversation in Web to inspect remote workspace files.',
    fileTooLarge: 'File is too large to preview inline.',
    previewFailed: 'Failed to load file preview.',
    openInWeb: 'Open in Web',
    browserTitle: 'Cloud Browser Session',
    browserReadyDesc:
      'Interactive remote browser streaming runs in the CubePlex Web console for this conversation.',
    browserIdleDesc:
      'Open a conversation in Cloud Sandbox mode to attach a remote browser session.',
    openBrowserInWeb: 'Open Live Browser in Web',
    terminalTitle: 'Cloud Sandbox Terminal',
    terminalReadyDesc:
      'Launch the interactive PTY shell in the CubePlex Web console to run commands directly inside the remote sandbox.',
    terminalIdleDesc:
      'Open a conversation in Cloud Sandbox mode to connect to its remote terminal.',
    openTerminalInWeb: 'Open Terminal in Web',
    statusConnected: 'ready',
    statusIdle: 'idle',
  },
  zh: {
    filesTab: '文件',
    browserTab: '浏览器',
    terminalTab: '终端',
    refresh: '刷新',
    upDir: '上级目录',
    backToFiles: '返回文件列表',
    loadingFiles: '正在加载工作区文件…',
    loadingPreview: '正在加载文件预览…',
    emptyDir: '该目录为空。',
    noSandboxTitle: '暂无运行中的云端沙箱',
    noSandboxDesc: '在云端沙箱模式下发起对话，或在网页端打开对话以查看远程工作区文件。',
    fileTooLarge: '文件过大，无法在线预览。',
    previewFailed: '加载文件预览失败。',
    openInWeb: '在网页端打开',
    browserTitle: '云端浏览器会话',
    browserReadyDesc: '当前对话的远程交互式浏览器画面可在 CubePlex 网页端实时查看和操作。',
    browserIdleDesc: '在云端沙箱模式下打开对话即可关联远程浏览器会话。',
    openBrowserInWeb: '在网页端打开实时浏览器',
    terminalTitle: '云端沙箱终端',
    terminalReadyDesc: '在 CubePlex 网页端打开交互式终端，直接在远程沙箱容器中执行命令。',
    terminalIdleDesc: '在云端沙箱模式下打开对话即可连接远程终端。',
    openTerminalInWeb: '在网页端打开终端',
    statusConnected: '就绪',
    statusIdle: '未激活',
  },
} as const

function buildWebConversationUrl(
  baseUrl: string,
  workspaceId: string | null,
  conversationId: string | null,
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  if (workspaceId && conversationId) {
    return `${cleanBase}/w/${encodeURIComponent(workspaceId)}/conversations/${encodeURIComponent(conversationId)}`
  }
  if (workspaceId) {
    return `${cleanBase}/w/${encodeURIComponent(workspaceId)}`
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

function isCodeFile(name: string): boolean {
  return /\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|css|scss|json|yaml|yml|toml|sh|sql|html|xml)$/i.test(
    name,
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
  const [fileContent, setFileContent] = useState<SandboxFileContent | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const webUrl = buildWebConversationUrl(baseUrl, workspaceId, conversationId)
  const hasSession = Boolean(workspaceId && conversationId)

  const loadFiles = useCallback(
    async (targetPath: string | null) => {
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
        if (targetPath) {
          params.set('path', targetPath)
        }
        if (conversationId) {
          params.set('conversation_id', conversationId)
        }
        const qs = params.toString()
        const res = await apiClient.get(`/api/v1/sandbox/files${qs ? `?${qs}` : ''}`)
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
        const sorted = [...data].sort((a, b) => {
          if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        setEntries(sorted)
      } catch {
        setEntries([])
        setSandboxUnavailable(true)
      } finally {
        setFilesLoading(false)
      }
    },
    [apiClient, workspaceId, conversationId],
  )

  useEffect(() => {
    setCurrentPath(null)
    setSelectedFile(null)
    setFileContent(null)
    setPreviewError(null)
  }, [conversationId, workspaceId])

  useEffect(() => {
    if (subTab === 'files') {
      void loadFiles(currentPath)
    }
  }, [subTab, currentPath, refreshKey, loadFiles])

  const openFilePreview = useCallback(
    async (entry: SandboxFileEntry) => {
      if (!apiClient || !workspaceId) return
      setSelectedFile(entry)
      setFileContent(null)
      setPreviewError(null)
      setPreviewLoading(true)
      try {
        const convQs = conversationId
          ? `&conversation_id=${encodeURIComponent(conversationId)}`
          : ''
        const res = await apiClient.get(
          `/api/v1/sandbox/files/content?path=${encodeURIComponent(entry.path)}${convQs}`,
        )
        if (res.status === 413) {
          setPreviewError(copy.fileTooLarge)
          return
        }
        if (!res.ok) {
          setPreviewError(copy.previewFailed)
          return
        }
        const data = (await res.json()) as SandboxFileContent
        setFileContent(data)
      } catch {
        setPreviewError(copy.previewFailed)
      } finally {
        setPreviewLoading(false)
      }
    },
    [apiClient, workspaceId, conversationId, copy.fileTooLarge, copy.previewFailed],
  )

  return (
    <div className="space-y-3 text-xs">
      {/* Symmetrical 3-tab selector: Files | Browser | Terminal */}
      <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5">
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
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setSelectedFile(null)
                  setFileContent(null)
                  setPreviewError(null)
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" />
                <span>{copy.backToFiles}</span>
              </button>
              <span className="font-mono text-[10px] text-muted-foreground">
                {formatFileSize(selectedFile.size)}
              </span>
            </div>

            <div className="truncate rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-[11px] text-foreground">
              {selectedFile.path}
            </div>

            {previewLoading ? (
              <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-card px-3 py-6 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>{copy.loadingPreview}</span>
              </div>
            ) : previewError ? (
              <div className="space-y-2 rounded-md border border-border bg-card p-3 text-muted-foreground">
                <p>{previewError}</p>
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
            ) : (
              <pre className="max-h-80 overflow-auto rounded-md border border-border bg-sunken p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {fileContent?.content ?? ''}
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
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left hover:bg-muted"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.is_dir ? (
                        <Folder className="size-3.5 shrink-0 text-info-fg" />
                      ) : isCodeFile(entry.name) ? (
                        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate font-mono text-[11px] text-foreground">
                        {entry.name}
                      </span>
                    </div>
                    {!entry.is_dir && (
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
        <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Globe className="size-3.5" />
              <span>{copy.browserTitle}</span>
            </div>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <span
                className={`size-2 rounded-full ${
                  hasSession ? 'bg-success-solid' : 'bg-muted-foreground'
                }`}
              />
              {hasSession ? copy.statusConnected : copy.statusIdle}
            </span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {hasSession ? copy.browserReadyDesc : copy.browserIdleDesc}
          </p>
          {webUrl && (
            <button
              type="button"
              onClick={() => onOpenExternalUrl(webUrl)}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <ExternalLink className="size-3.5" />
              <span>{copy.openBrowserInWeb}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Terminal className="size-3.5" />
              <span>{copy.terminalTitle}</span>
            </div>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <span
                className={`size-2 rounded-full ${
                  hasSession ? 'bg-success-solid' : 'bg-muted-foreground'
                }`}
              />
              {hasSession ? copy.statusConnected : copy.statusIdle}
            </span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {hasSession ? copy.terminalReadyDesc : copy.terminalIdleDesc}
          </p>
          {webUrl && (
            <button
              type="button"
              onClick={() => onOpenExternalUrl(webUrl)}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <ExternalLink className="size-3.5" />
              <span>{copy.openTerminalInWeb}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
