import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Maximize2,
  Minimize2,
  RotateCcw,
  Terminal,
} from 'lucide-react'
import type { DesktopLocale, DesktopPlatform } from '@shared/types'
import type { TaskFileChange, TaskFileOperation } from '../lib/taskFileChanges'

export interface LocalTaskChangesPanelProps {
  changes: TaskFileChange[]
  fallbackPaths?: string[]
  availableCheckpointPaths?: Set<string>
  platform?: DesktopPlatform
  locale?: DesktopLocale
  onRevealPath: (targetPath: string) => void
  onOpenTerminal?: (targetPath: string) => void
  onRevertFile?: (filePath: string) => void | Promise<void>
}

const COPY = {
  en: {
    heading: 'Changed in this task',
    empty: 'No local files modified yet.',
    revealMac: 'Reveal in Finder',
    revealWin: 'Reveal in Explorer',
    openTerminal: 'Open in Terminal',
    toggleDiff: 'Toggle diff preview',
    revert: 'Revert',
    confirmRevert: 'Confirm revert',
    cancel: 'Cancel',
    reverting: 'Reverting…',
    reverted: 'Reverted',
    revertFailed: 'Revert failed',
    fullDiff: 'Full diff',
    compactDiff: 'Compact diff',
  },
  zh: {
    heading: '本次任务变更的文件',
    empty: '暂未修改本地文件。',
    revealMac: '在访达中显示',
    revealWin: '在资源管理器中显示',
    openTerminal: '在终端中打开',
    toggleDiff: '展开或收起差异预览',
    revert: '回滚',
    confirmRevert: '确认回滚',
    cancel: '取消',
    reverting: '回滚中…',
    reverted: '已回滚',
    revertFailed: '回滚失败',
    fullDiff: '完整差异',
    compactDiff: '精简差异',
  },
} as const

function operationBadge(op: TaskFileOperation): { letter: string; className: string } {
  switch (op) {
    case 'created':
      return { letter: 'A', className: 'text-success-fg' }
    case 'deleted':
      return { letter: 'D', className: 'text-danger-fg' }
    default:
      return { letter: 'M', className: 'text-info-fg' }
  }
}

function splitFilePath(fullPath: string): { name: string; dir: string } {
  const normalized = fullPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx === -1) return { name: fullPath, dir: '' }
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx),
  }
}

function diffLineClass(line: string): string {
  if (line.startsWith('+ ')) return 'bg-success-surface/60 text-success-fg'
  if (line.startsWith('- ')) return 'bg-danger-surface/60 text-danger-fg'
  return 'text-muted-foreground'
}

export function LocalTaskChangesPanel({
  changes,
  fallbackPaths = [],
  availableCheckpointPaths,
  platform = 'macos',
  locale = 'en',
  onRevealPath,
  onOpenTerminal,
  onRevertFile,
}: LocalTaskChangesPanelProps) {
  const copy = COPY[locale] ?? COPY.en
  const revealLabel = platform === 'windows' ? copy.revealWin : copy.revealMac
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({})
  const [fullDiffPaths, setFullDiffPaths] = useState<Record<string, boolean>>({})
  const [confirmRevertPaths, setConfirmRevertPaths] = useState<Record<string, boolean>>({})
  const [revertingPaths, setRevertingPaths] = useState<Record<string, boolean>>({})
  const [revertedPaths, setRevertedPaths] = useState<Record<string, boolean>>({})
  const [revertErrors, setRevertErrors] = useState<Record<string, string>>({})
  const prevToolCountsRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    const prevCounts = prevToolCountsRef.current
    const changedAgain: string[] = []
    for (const item of changes) {
      const prev = prevCounts.get(item.path)
      if (prev !== undefined && item.toolCallCount > prev) {
        changedAgain.push(item.path)
      }
      prevCounts.set(item.path, item.toolCallCount)
    }
    if (changedAgain.length > 0) {
      setRevertedPaths((prev) => {
        let mutated = false
        const next = { ...prev }
        for (const p of changedAgain) {
          if (next[p]) {
            delete next[p]
            mutated = true
          }
        }
        return mutated ? next : prev
      })
    }
  }, [changes])

  const handleConfirmRevert = async (filePath: string) => {
    if (!onRevertFile) return
    setRevertingPaths((prev) => ({ ...prev, [filePath]: true }))
    setRevertErrors((prev) => {
      const next = { ...prev }
      delete next[filePath]
      return next
    })
    try {
      await onRevertFile(filePath)
      setRevertedPaths((prev) => ({ ...prev, [filePath]: true }))
      setConfirmRevertPaths((prev) => ({ ...prev, [filePath]: false }))
    } catch (err) {
      const message = err instanceof Error ? err.message : copy.revertFailed
      setRevertErrors((prev) => ({ ...prev, [filePath]: message }))
    } finally {
      setRevertingPaths((prev) => ({ ...prev, [filePath]: false }))
    }
  }

  const mergedChanges = useMemo<TaskFileChange[]>(() => {
    const caseInsensitive = platform === 'macos' || platform === 'windows'
    const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p)
    const seen = new Set<string>()
    const deduped: TaskFileChange[] = []
    for (const change of changes) {
      const key = norm(change.path)
      if (!change.path || seen.has(key)) continue
      seen.add(key)
      deduped.push(change)
    }
    for (const path of fallbackPaths) {
      const key = norm(path)
      if (!path || seen.has(key)) continue
      seen.add(key)
      deduped.push({
        path,
        operation: 'modified',
        addedLines: 0,
        removedLines: 0,
        toolCallCount: 0,
      })
    }
    return deduped
  }, [changes, fallbackPaths, platform])

  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          {copy.heading}
        </span>
        {mergedChanges.length > 0 && (
          <span className="font-mono text-[10px] text-muted-foreground">
            {mergedChanges.length}
          </span>
        )}
      </div>

      {mergedChanges.length === 0 ? (
        <p className="rounded-md border border-border px-3 py-2 text-muted-foreground">
          {copy.empty}
        </p>
      ) : (
        <div className="space-y-1.5">
          {mergedChanges.map((item) => {
            const { name, dir } = splitFilePath(item.path)
            const badge = operationBadge(item.operation)
            const hasDiff = Boolean(item.diffPreview)
            const expanded = Boolean(expandedPaths[item.path])
            const isFullDiff = Boolean(fullDiffPaths[item.path])
            const confirmingRevert = Boolean(confirmRevertPaths[item.path])
            const isReverting = Boolean(revertingPaths[item.path])
            const isReverted = Boolean(revertedPaths[item.path])
            const revertError = revertErrors[item.path]

            return (
              <div
                key={item.path}
                className="overflow-hidden rounded-md border border-border bg-card"
              >
                <div className="flex items-center gap-1.5 px-2 py-1.5">
                  {hasDiff ? (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedPaths((prev) => ({
                          ...prev,
                          [item.path]: !prev[item.path],
                        }))
                      }
                      aria-label={copy.toggleDiff}
                      aria-expanded={expanded}
                      className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {expanded ? (
                        <ChevronDown className="size-3" />
                      ) : (
                        <ChevronRight className="size-3" />
                      )}
                    </button>
                  ) : (
                    <span className="size-4 shrink-0" />
                  )}

                  <span
                    className={`w-3 shrink-0 text-center font-mono text-[10px] font-semibold ${badge.className}`}
                  >
                    {badge.letter}
                  </span>

                  <div className="min-w-0 flex-1" title={item.path}>
                    <div className="truncate font-mono text-[11px] font-medium text-foreground">
                      {name}
                    </div>
                    {dir && (
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {dir}
                      </div>
                    )}
                  </div>

                  {isReverted && (
                    <span
                      data-testid="file-reverted-badge"
                      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                    >
                      <Check className="size-2.5" />
                      <span>{copy.reverted}</span>
                    </span>
                  )}

                  {(item.addedLines > 0 || item.removedLines > 0) && (
                    <div className="flex shrink-0 items-center gap-1 font-mono text-[10px] font-medium">
                      {item.addedLines > 0 && (
                        <span className="text-success-fg">+{item.addedLines}</span>
                      )}
                      {item.removedLines > 0 && (
                        <span className="text-danger-fg">-{item.removedLines}</span>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/70 bg-muted/30 px-2 py-1">
                  <button
                    type="button"
                    onClick={() => onRevealPath(item.path)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <FolderOpen className="size-3" />
                    <span>{revealLabel}</span>
                  </button>
                  {onOpenTerminal && (
                    <button
                      type="button"
                      onClick={() => onOpenTerminal(item.path)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Terminal className="size-3" />
                      <span>{copy.openTerminal}</span>
                    </button>
                  )}
                  {hasDiff && expanded && (
                    <button
                      type="button"
                      data-testid="toggle-full-diff"
                      onClick={() =>
                        setFullDiffPaths((prev) => ({
                          ...prev,
                          [item.path]: !prev[item.path],
                        }))
                      }
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {isFullDiff ? (
                        <Minimize2 className="size-3" />
                      ) : (
                        <Maximize2 className="size-3" />
                      )}
                      <span>{isFullDiff ? copy.compactDiff : copy.fullDiff}</span>
                    </button>
                  )}
                  {onRevertFile &&
                    !isReverted &&
                    (!availableCheckpointPaths ||
                      (() => {
                        let s = item.path.replace(/\\/g, '/')
                        if (platform === 'macos') {
                          s = s.replace(/^\/private\/(var|tmp|etc)\//i, '/$1/')
                        }
                        const key =
                          platform === 'macos' || platform === 'windows' ? s.toLowerCase() : s
                        return availableCheckpointPaths.has(key)
                      })()) && (
                      <div className="ml-auto flex items-center gap-1">
                        {confirmingRevert ? (
                          <>
                            <button
                              type="button"
                              disabled={isReverting}
                              data-testid="confirm-revert-file"
                              onClick={() => void handleConfirmRevert(item.path)}
                              className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive hover:bg-destructive/25 disabled:opacity-50"
                            >
                              <RotateCcw className="size-3" />
                              <span>{isReverting ? copy.reverting : copy.confirmRevert}</span>
                            </button>
                            <button
                              type="button"
                              disabled={isReverting}
                              onClick={() =>
                                setConfirmRevertPaths((prev) => ({ ...prev, [item.path]: false }))
                              }
                              className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                            >
                              {copy.cancel}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            data-testid="revert-file-button"
                            onClick={() =>
                              setConfirmRevertPaths((prev) => ({ ...prev, [item.path]: true }))
                            }
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <RotateCcw className="size-3" />
                            <span>{copy.revert}</span>
                          </button>
                        )}
                      </div>
                    )}
                </div>

                {revertError && (
                  <div className="border-t border-destructive/30 bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
                    {revertError}
                  </div>
                )}

                {hasDiff && expanded && item.diffPreview && (
                  <pre
                    className={`${
                      isFullDiff ? 'max-h-[32rem]' : 'max-h-48'
                    } overflow-auto border-t border-border bg-sunken p-2 font-mono text-[10px] leading-relaxed`}
                  >
                    {item.diffPreview.split('\n').map((line, idx) => (
                      <div key={idx} className={`flex gap-2 px-1 ${diffLineClass(line)}`}>
                        {isFullDiff && (
                          <span className="w-6 shrink-0 select-none text-right text-muted-foreground/60">
                            {idx + 1}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 whitespace-pre">{line}</span>
                      </div>
                    ))}
                  </pre>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
