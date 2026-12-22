import { useCallback, useEffect, useState } from 'react'
import {
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import type { AuthorizedRoot, DesktopLocale, DesktopPlatform } from '@shared/types'

export interface LocalFileTreeEntry {
  name: string
  path: string
  isDirectory: boolean
  sizeBytes: number
  updatedAt: string
}

export interface LocalFilePreviewResult {
  path: string
  name: string
  content: string
  truncated: boolean
  sizeBytes: number
  encoding?: 'utf-8'
}

export interface LocalFileMentionTarget {
  path: string
  name: string
  relativePath: string
  rootLabel: string
}

export interface LocalFileTreeProps {
  roots: AuthorizedRoot[]
  platform?: DesktopPlatform
  locale?: DesktopLocale
  onListDir: (dirPath: string) => Promise<LocalFileTreeEntry[]>
  onReadFilePreview?: (filePath: string) => Promise<LocalFilePreviewResult>
  onRevealPath: (targetPath: string) => void
  onOpenTerminal?: (targetPath: string) => void
  onRemoveRoot?: (rootId: string) => void
  onMentionFile?: (target: LocalFileMentionTarget) => void
}

const CODE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|sql|css|scss|html|xml|json|yaml|yml|toml|vue|svelte)$/i

const COPY = {
  en: {
    emptyDir: 'Empty folder',
    loadError: 'Could not load directory',
    retry: 'Retry',
    loading: 'Loading…',
    previewLoading: 'Loading preview…',
    previewUnavailable: 'Preview is not available for this file.',
    truncatedNotice: 'Preview truncated for large file.',
    revealMac: 'Reveal in Finder',
    revealWin: 'Reveal in Explorer',
    openTerminal: 'Open in Terminal',
    removeRoot: 'Remove folder',
    copyPath: 'Copy Path',
    copied: 'Copied',
    mention: '@ Mention',
    closePreview: 'Close preview',
    expandFolder: (name: string) => `Expand ${name}`,
    collapseFolder: (name: string) => `Collapse ${name}`,
  },
  zh: {
    emptyDir: '空文件夹',
    loadError: '无法加载目录',
    retry: '重试',
    loading: '加载中…',
    previewLoading: '正在加载预览…',
    previewUnavailable: '无法预览该文件。',
    truncatedNotice: '文件较大，预览已截断。',
    revealMac: '在访达中显示',
    revealWin: '在资源管理器中显示',
    openTerminal: '在终端中打开',
    removeRoot: '移除目录',
    copyPath: '复制路径',
    copied: '已复制',
    mention: '@ 引用',
    closePreview: '关闭预览',
    expandFolder: (name: string) => `展开 ${name}`,
    collapseFolder: (name: string) => `收起 ${name}`,
  },
} as const

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function computeRelativePath(rootPath: string, targetPath: string): string {
  const normRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const normTarget = targetPath.replace(/\\/g, '/')
  if (normTarget.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
    return normTarget.slice(normRoot.length + 1)
  }
  return targetPath
}

interface DirLoadState {
  status: 'loading' | 'loaded' | 'error'
  entries: LocalFileTreeEntry[]
  error?: string
}

interface PreviewModalState {
  filePath: string
  fileName: string
  rootPath: string
  rootLabel: string
  status: 'loading' | 'loaded' | 'error'
  data?: LocalFilePreviewResult
  error?: string
}

export function LocalFileTree({
  roots,
  platform = 'macos',
  locale = 'en',
  onListDir,
  onReadFilePreview,
  onRevealPath,
  onOpenTerminal,
  onRemoveRoot,
  onMentionFile,
}: LocalFileTreeProps) {
  const copy = COPY[locale] ?? COPY.en
  const revealLabel = platform === 'windows' ? copy.revealWin : copy.revealMac

  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [dirStates, setDirStates] = useState<Record<string, DirLoadState>>({})
  const [preview, setPreview] = useState<PreviewModalState | null>(null)
  const [copiedPath, setCopiedPath] = useState<string | null>(null)

  const loadDirectory = useCallback(
    async (dirPath: string) => {
      setDirStates((prev) => ({
        ...prev,
        [dirPath]: { status: 'loading', entries: prev[dirPath]?.entries ?? [] },
      }))
      try {
        const entries = await onListDir(dirPath)
        setDirStates((prev) => ({
          ...prev,
          [dirPath]: { status: 'loaded', entries },
        }))
      } catch (err) {
        const message = err instanceof Error ? err.message : copy.loadError
        setDirStates((prev) => ({
          ...prev,
          [dirPath]: { status: 'error', entries: [], error: message },
        }))
      }
    },
    [copy.loadError, onListDir],
  )

  const toggleDirectory = useCallback(
    (dirPath: string) => {
      const nextExpanded = !expandedDirs[dirPath]
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: nextExpanded }))
      if (nextExpanded && !dirStates[dirPath]) {
        void loadDirectory(dirPath)
      }
    },
    [dirStates, expandedDirs, loadDirectory],
  )

  const handleCopyPath = useCallback(async (targetPath: string) => {
    try {
      await navigator.clipboard?.writeText(targetPath)
      setCopiedPath(targetPath)
      window.setTimeout(() => {
        setCopiedPath((current) => (current === targetPath ? null : current))
      }, 1500)
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }, [])

  const openFilePreview = useCallback(
    async (entry: LocalFileTreeEntry, root: AuthorizedRoot) => {
      const baseState: PreviewModalState = {
        filePath: entry.path,
        fileName: entry.name,
        rootPath: root.path,
        rootLabel: root.label,
        status: onReadFilePreview ? 'loading' : 'error',
        error: onReadFilePreview ? undefined : copy.previewUnavailable,
      }
      setPreview(baseState)

      if (!onReadFilePreview) return
      try {
        const result = await onReadFilePreview(entry.path)
        setPreview((current) =>
          current && current.filePath === entry.path
            ? { ...current, status: 'loaded', data: result }
            : current,
        )
      } catch (err) {
        const message = err instanceof Error ? err.message : copy.previewUnavailable
        setPreview((current) =>
          current && current.filePath === entry.path
            ? { ...current, status: 'error', error: message }
            : current,
        )
      }
    },
    [copy.previewUnavailable, onReadFilePreview],
  )

  useEffect(() => {
    if (!preview) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPreview(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [preview])

  const renderEntries = (dirPath: string, root: AuthorizedRoot, depth: number) => {
    const state = dirStates[dirPath]
    if (!state || state.status === 'loading') {
      return (
        <div
          className="flex items-center gap-1.5 py-1 text-2xs text-muted-foreground"
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
        >
          <Loader2 className="size-3 animate-spin" aria-hidden />
          <span>{copy.loading}</span>
        </div>
      )
    }
    if (state.status === 'error') {
      return (
        <div
          className="flex items-center justify-between gap-2 py-1 pr-2 text-2xs text-danger-fg"
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
        >
          <span className="truncate">{state.error || copy.loadError}</span>
          <button
            type="button"
            onClick={() => void loadDirectory(dirPath)}
            className="shrink-0 font-medium text-primary hover:underline"
          >
            {copy.retry}
          </button>
        </div>
      )
    }
    if (state.entries.length === 0) {
      return (
        <div className="py-1 text-2xs text-faint" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
          {copy.emptyDir}
        </div>
      )
    }

    return (
      <div className="space-y-0.5">
        {state.entries.map((entry) => {
          const isExpanded = Boolean(expandedDirs[entry.path])
          const isCode = !entry.isDirectory && CODE_EXT_RE.test(entry.name)

          if (entry.isDirectory) {
            return (
              <div key={entry.path}>
                <div
                  className="group flex items-center gap-1 rounded py-1 pr-1 hover:bg-muted/70"
                  style={{ paddingLeft: `${depth * 14 + 4}px` }}
                >
                  <button
                    type="button"
                    onClick={() => toggleDirectory(entry.path)}
                    aria-expanded={isExpanded}
                    aria-label={
                      isExpanded ? copy.collapseFolder(entry.name) : copy.expandFolder(entry.name)
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {isExpanded ? (
                      <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    {isExpanded ? (
                      <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="truncate text-xs text-foreground">{entry.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRevealPath(entry.path)}
                    title={revealLabel}
                    aria-label={`${revealLabel}: ${entry.name}`}
                    className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <FolderOpen className="size-3" aria-hidden />
                  </button>
                </div>
                {isExpanded && renderEntries(entry.path, root, depth + 1)}
              </div>
            )
          }

          return (
            <div
              key={entry.path}
              className="group flex items-center gap-1 rounded py-1 pr-1 hover:bg-muted/70"
              style={{ paddingLeft: `${depth * 14 + 18}px` }}
            >
              <button
                type="button"
                onClick={() => void openFilePreview(entry, root)}
                title={entry.path}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {isCode ? (
                  <FileCode className="size-3.5 shrink-0 text-primary" aria-hidden />
                ) : (
                  <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="truncate font-mono text-xs text-foreground">{entry.name}</span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                {onMentionFile && (
                  <button
                    type="button"
                    onClick={() =>
                      onMentionFile({
                        path: entry.path,
                        name: entry.name,
                        relativePath: computeRelativePath(root.path, entry.path),
                        rootLabel: root.label,
                      })
                    }
                    title={copy.mention}
                    aria-label={`${copy.mention} ${entry.name}`}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-primary"
                  >
                    <AtSign className="size-3" aria-hidden />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleCopyPath(entry.path)}
                  title={copiedPath === entry.path ? copy.copied : copy.copyPath}
                  aria-label={`${copy.copyPath} ${entry.name}`}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {copiedPath === entry.path ? (
                    <Check className="size-3 text-success-fg" aria-hidden />
                  ) : (
                    <Copy className="size-3" aria-hidden />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onRevealPath(entry.path)}
                  title={revealLabel}
                  aria-label={`${revealLabel}: ${entry.name}`}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <FolderOpen className="size-3" aria-hidden />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="space-y-1.5" data-testid="local-file-tree">
      {roots.map((root) => {
        const isExpanded = Boolean(expandedDirs[root.path])
        return (
          <div key={root.id} className="overflow-hidden rounded-md border border-border bg-card">
            <div className="flex items-center justify-between gap-1 px-2 py-1.5">
              <button
                type="button"
                onClick={() => toggleDirectory(root.path)}
                aria-expanded={isExpanded}
                aria-label={
                  isExpanded ? copy.collapseFolder(root.label) : copy.expandFolder(root.label)
                }
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {isExpanded ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">{root.label}</div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">
                    {root.path}
                  </div>
                </div>
              </button>

              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => onRevealPath(root.path)}
                  title={revealLabel}
                  aria-label={`${revealLabel}: ${root.label}`}
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <FolderOpen className="size-3.5" aria-hidden />
                </button>
                {onOpenTerminal && (
                  <button
                    type="button"
                    onClick={() => onOpenTerminal(root.path)}
                    title={copy.openTerminal}
                    aria-label={`${copy.openTerminal} ${root.label}`}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Terminal className="size-3.5" aria-hidden />
                  </button>
                )}
                {onRemoveRoot && (
                  <button
                    type="button"
                    onClick={() => onRemoveRoot(root.id)}
                    title={copy.removeRoot}
                    aria-label={`${copy.removeRoot} ${root.label}`}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                )}
              </div>
            </div>

            {isExpanded && (
              <div className="border-t border-border/70 bg-background/50 px-1 py-1">
                {renderEntries(root.path, root, 0)}
              </div>
            )}
          </div>
        )
      })}

      {preview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={preview.fileName}
          className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/25 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setPreview(null)
            }
          }}
        >
          <div className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border-strong bg-popover shadow-lg">
            <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="truncate font-mono text-sm font-medium text-foreground">
                  {preview.fileName}
                </div>
                <div className="truncate font-mono text-2xs text-muted-foreground">
                  {preview.filePath}
                  {preview.data ? ` · ${formatByteSize(preview.data.sizeBytes)}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreview(null)}
                aria-label={copy.closePreview}
                className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-card px-3.5 py-2">
              <button
                type="button"
                onClick={() => onRevealPath(preview.filePath)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-raised px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
              >
                <FolderOpen className="size-3.5" aria-hidden />
                <span>{revealLabel}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyPath(preview.filePath)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-raised px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
              >
                {copiedPath === preview.filePath ? (
                  <Check className="size-3.5 text-success-fg" aria-hidden />
                ) : (
                  <Copy className="size-3.5" aria-hidden />
                )}
                <span>{copiedPath === preview.filePath ? copy.copied : copy.copyPath}</span>
              </button>
              {onMentionFile && (
                <button
                  type="button"
                  onClick={() => {
                    onMentionFile({
                      path: preview.filePath,
                      name: preview.fileName,
                      relativePath: computeRelativePath(preview.rootPath, preview.filePath),
                      rootLabel: preview.rootLabel,
                    })
                    setPreview(null)
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <AtSign className="size-3.5" aria-hidden />
                  <span>{copy.mention}</span>
                </button>
              )}
            </div>

            <div className="flex-1 overflow-auto bg-sunken p-3.5">
              {preview.status === 'loading' ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                  <span>{copy.previewLoading}</span>
                </div>
              ) : preview.status === 'error' ? (
                <div className="rounded border border-danger-border bg-danger-surface px-3 py-2 text-xs text-danger-fg">
                  {preview.error || copy.previewUnavailable}
                </div>
              ) : (
                <>
                  {preview.data?.truncated && (
                    <div className="mb-2 rounded border border-warning-border bg-warning-surface px-2.5 py-1 text-2xs text-warning-fg">
                      {copy.truncatedNotice}
                    </div>
                  )}
                  <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                    {preview.data?.content ?? ''}
                  </pre>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
