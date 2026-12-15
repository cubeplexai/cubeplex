import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  OctagonX,
  RefreshCw,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react'
import {
  getConversationExecutionGeneration,
  listRecentBackgroundTasks,
  stopAllConversationWork,
  stopBackgroundTask,
  type ApiClient,
  type BackgroundTask,
  type BackgroundTaskState,
} from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'

export interface BackgroundTasksPanelProps {
  apiClient: ApiClient | null
  conversationId: string | null
  refreshKey?: number
  locale?: DesktopLocale
  onTasksChanged?: (tasks: BackgroundTask[]) => void
}

const POLL_INTERVAL_MS = 5_000

const COPY = {
  en: {
    title: 'Background Tasks',
    refresh: 'Refresh',
    stopAll: 'Stop All',
    stoppingAll: 'Stopping…',
    stop: 'Stop',
    stopping: 'Stopping…',
    empty: 'No background tasks for this conversation.',
    noConversation: 'Open a conversation to inspect background tasks.',
    loading: 'Loading background tasks…',
    loadError: 'Failed to load background tasks.',
    stopError: 'Failed to stop task.',
    stopAllError: 'Failed to stop all tasks.',
    activeCount: (n: number) => `${n} active`,
    output: 'Output',
    loadingOutput: 'Loading output…',
    outputEmpty: 'No output captured yet.',
    outputTooLarge: 'Output is too large to preview inline.',
    outputUnavailable: 'Output is no longer available.',
    outputError: 'Failed to load task output.',
    exitCode: (code: number) => `exit ${code}`,
    summary: 'Summary',
    command: 'Command',
    states: {
      starting: 'Starting',
      running: 'Running',
      waiting_input: 'Waiting',
      succeeded: 'Succeeded',
      failed: 'Failed',
      cancelled: 'Cancelled',
      unknown: 'Unknown',
    } as Record<BackgroundTaskState, string>,
  },
  zh: {
    title: '后台任务',
    refresh: '刷新',
    stopAll: '全部停止',
    stoppingAll: '停止中…',
    stop: '停止',
    stopping: '停止中…',
    empty: '当前对话暂无后台任务。',
    noConversation: '打开一个对话以查看后台任务。',
    loading: '正在加载后台任务…',
    loadError: '加载后台任务失败。',
    stopError: '停止任务失败。',
    stopAllError: '停止全部任务失败。',
    activeCount: (n: number) => `${n} 个运行中`,
    output: '输出日志',
    loadingOutput: '正在加载输出…',
    outputEmpty: '暂无输出内容。',
    outputTooLarge: '输出过大，无法在线预览。',
    outputUnavailable: '输出日志已不可用。',
    outputError: '加载任务输出失败。',
    exitCode: (code: number) => `退出码 ${code}`,
    summary: '结果摘要',
    command: '命令',
    states: {
      starting: '启动中',
      running: '运行中',
      waiting_input: '等待输入',
      succeeded: '已完成',
      failed: '失败',
      cancelled: '已取消',
      unknown: '未知',
    } as Record<BackgroundTaskState, string>,
  },
} as const

function isInflightState(state: BackgroundTaskState): boolean {
  return (
    state === 'starting' || state === 'running' || state === 'waiting_input' || state === 'unknown'
  )
}

interface OutputState {
  loading: boolean
  content: string | null
  error: string | null
}

async function fetchTaskOutput(
  client: ApiClient,
  conversationId: string,
  taskId: string,
  copy: (typeof COPY)[DesktopLocale],
): Promise<{ content: string | null; error: string | null }> {
  const path =
    `/api/v1/conversations/${encodeURIComponent(conversationId)}` +
    `/background-tasks/${encodeURIComponent(taskId)}/output`
  const res = await client.get(path)
  if (res.status === 413) {
    return { content: null, error: copy.outputTooLarge }
  }
  if (res.status === 410 || res.status === 404) {
    return { content: null, error: copy.outputUnavailable }
  }
  if (!res.ok) {
    return { content: null, error: copy.outputError }
  }
  const data = (await res.json()) as { content?: string }
  return { content: data.content ?? '', error: null }
}

function StatusIcon({ state }: { state: BackgroundTaskState }) {
  switch (state) {
    case 'starting':
    case 'running':
      return <Loader2 className="size-3.5 shrink-0 animate-spin text-info-fg" />
    case 'waiting_input':
      return <Clock className="size-3.5 shrink-0 text-warning-fg" />
    case 'succeeded':
      return <CheckCircle2 className="size-3.5 shrink-0 text-success-fg" />
    case 'failed':
      return <XCircle className="size-3.5 shrink-0 text-danger-fg" />
    case 'cancelled':
      return <Ban className="size-3.5 shrink-0 text-muted-foreground" />
    default:
      return <Clock className="size-3.5 shrink-0 text-muted-foreground" />
  }
}

function stateBadgeClass(state: BackgroundTaskState): string {
  switch (state) {
    case 'starting':
    case 'running':
      return 'border-info-border bg-info-surface text-info-fg'
    case 'waiting_input':
      return 'border-warning-border bg-warning-surface text-warning-fg'
    case 'succeeded':
      return 'border-success-border bg-success-surface text-success-fg'
    case 'failed':
      return 'border-danger-border bg-danger-surface text-danger-fg'
    default:
      return 'border-border bg-muted text-muted-foreground'
  }
}

export function BackgroundTasksPanel({
  apiClient,
  conversationId,
  refreshKey = 0,
  locale = 'en',
  onTasksChanged,
}: BackgroundTasksPanelProps) {
  const copy = COPY[locale] ?? COPY.en
  const [tasks, setTasks] = useState<BackgroundTask[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({})
  const [stoppingAll, setStoppingAll] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [outputs, setOutputs] = useState<Record<string, OutputState>>({})
  const onTasksChangedRef = useRef(onTasksChanged)
  onTasksChangedRef.current = onTasksChanged

  const loadTasks = useCallback(
    async (silent = false) => {
      if (!apiClient || !conversationId) {
        setTasks([])
        setError(null)
        return
      }
      if (!silent) setLoading(true)
      try {
        const items = await listRecentBackgroundTasks(apiClient, conversationId, 50)
        setTasks(items)
        setError(null)
        onTasksChangedRef.current?.(items)
      } catch {
        if (!silent) setError(copy.loadError)
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [apiClient, conversationId, copy.loadError],
  )

  useEffect(() => {
    setExpandedIds({})
    setOutputs({})
    void loadTasks(false)
  }, [loadTasks, refreshKey])

  const hasActiveTasks = useMemo(
    () => tasks.some((t) => isInflightState(t.state) || t.cleanup_pending),
    [tasks],
  )

  useEffect(() => {
    if (!apiClient || !conversationId || !hasActiveTasks) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadTasks(true)
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [apiClient, conversationId, hasActiveTasks, loadTasks])

  const loadOutput = useCallback(
    async (taskId: string) => {
      if (!apiClient || !conversationId) return
      setOutputs((prev) => ({
        ...prev,
        [taskId]: { loading: true, content: prev[taskId]?.content ?? null, error: null },
      }))
      try {
        const res = await fetchTaskOutput(apiClient, conversationId, taskId, copy)
        setOutputs((prev) => ({
          ...prev,
          [taskId]: { loading: false, content: res.content, error: res.error },
        }))
      } catch {
        setOutputs((prev) => ({
          ...prev,
          [taskId]: { loading: false, content: null, error: copy.outputError },
        }))
      }
    },
    [apiClient, conversationId, copy],
  )

  const handleToggleExpand = useCallback(
    (task: BackgroundTask) => {
      setExpandedIds((prev) => {
        const nextOpen = !prev[task.id]
        if (nextOpen && task.capabilities.logs_supported && !outputs[task.id]) {
          void loadOutput(task.id)
        }
        return { ...prev, [task.id]: nextOpen }
      })
    },
    [loadOutput, outputs],
  )

  const handleStopTask = useCallback(
    async (taskId: string) => {
      if (!apiClient || !conversationId) return
      setStoppingIds((prev) => ({ ...prev, [taskId]: true }))
      setError(null)
      try {
        const res = await stopBackgroundTask(apiClient, conversationId, taskId)
        setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
      } catch {
        setError(copy.stopError)
      } finally {
        setStoppingIds((prev) => ({ ...prev, [taskId]: false }))
      }
    },
    [apiClient, conversationId, copy.stopError],
  )

  const handleStopAll = useCallback(async () => {
    if (!apiClient || !conversationId) return
    setStoppingAll(true)
    setError(null)
    try {
      let generation = tasks.reduce((max, t) => Math.max(max, t.execution_generation), 0)
      if (generation === 0) {
        generation = await getConversationExecutionGeneration(apiClient, conversationId)
      }
      await stopAllConversationWork(apiClient, conversationId, generation)
      await loadTasks(true)
    } catch {
      setError(copy.stopAllError)
    } finally {
      setStoppingAll(false)
    }
  }, [apiClient, conversationId, copy.stopAllError, loadTasks, tasks])

  const sortedTasks = useMemo(() => {
    return [...tasks].sort((a, b) => {
      const aActive = isInflightState(a.state) ? 0 : 1
      const bActive = isInflightState(b.state) ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      return b.created_at.localeCompare(a.created_at)
    })
  }, [tasks])

  const activeCount = useMemo(() => tasks.filter((t) => isInflightState(t.state)).length, [tasks])

  if (!conversationId || !apiClient) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
        {copy.noConversation}
      </div>
    )
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {copy.title}
          </span>
          {activeCount > 0 && (
            <span className="rounded-full border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-medium text-info-fg">
              {copy.activeCount(activeCount)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {activeCount > 0 && (
            <button
              type="button"
              disabled={stoppingAll}
              onClick={() => void handleStopAll()}
              className="inline-flex items-center gap-1 rounded-md border border-danger-border bg-danger-surface px-2 py-1 text-[11px] font-medium text-danger-fg hover:opacity-90 disabled:opacity-50"
            >
              <OctagonX className="size-3" />
              <span>{stoppingAll ? copy.stoppingAll : copy.stopAll}</span>
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadTasks(false)}
            aria-label={copy.refresh}
            className="grid size-6 place-items-center rounded-md border border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`size-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-danger-border bg-danger-surface px-2.5 py-2 text-[11px] text-danger-fg">
          {error}
        </div>
      )}

      {loading && tasks.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-card px-3 py-6 text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          <span>{copy.loading}</span>
        </div>
      ) : sortedTasks.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-3 py-5 text-center text-muted-foreground">
          {copy.empty}
        </div>
      ) : (
        <div className="space-y-2">
          {sortedTasks.map((task) => {
            const expanded = Boolean(expandedIds[task.id])
            const inflight = isInflightState(task.state)
            const stopping = Boolean(stoppingIds[task.id])
            const outputState = outputs[task.id]
            const title = task.description || task.details?.command || task.kind || task.id

            return (
              <div
                key={task.id}
                className="overflow-hidden rounded-md border border-border bg-card"
              >
                <div className="flex items-start gap-2 px-2.5 py-2">
                  <button
                    type="button"
                    onClick={() => handleToggleExpand(task)}
                    aria-expanded={expanded}
                    className="mt-0.5 grid size-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {expanded ? (
                      <ChevronDown className="size-3.5" />
                    ) : (
                      <ChevronRight className="size-3.5" />
                    )}
                  </button>

                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => handleToggleExpand(task)}
                      className="flex w-full items-center gap-1.5 text-left"
                    >
                      <StatusIcon state={task.state} />
                      <span className="truncate font-medium text-foreground" title={title}>
                        {title}
                      </span>
                    </button>

                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${stateBadgeClass(task.state)}`}
                      >
                        {copy.states[task.state] ?? task.state}
                      </span>
                      {task.details?.exit_code != null && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {copy.exitCode(task.details.exit_code)}
                        </span>
                      )}
                      {task.kind && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {task.kind}
                        </span>
                      )}
                    </div>
                  </div>

                  {inflight && task.capabilities.can_stop && (
                    <button
                      type="button"
                      disabled={stopping}
                      onClick={() => void handleStopTask(task.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-danger-border bg-danger-surface px-2 py-1 text-[10px] font-medium text-danger-fg hover:opacity-90 disabled:opacity-50"
                    >
                      <Square className="size-2.5 fill-current" />
                      <span>{stopping ? copy.stopping : copy.stop}</span>
                    </button>
                  )}
                </div>

                {expanded && (
                  <div className="space-y-2 border-t border-border bg-sunken px-2.5 py-2">
                    {task.details?.command && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                          <Terminal className="size-3" />
                          <span>{copy.command}</span>
                        </div>
                        <pre className="overflow-x-auto rounded border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                          {task.details.command}
                        </pre>
                      </div>
                    )}

                    {task.result_summary && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                          {copy.summary}
                        </div>
                        <p className="whitespace-pre-wrap break-words text-[11px] text-foreground">
                          {task.result_summary}
                        </p>
                      </div>
                    )}

                    {task.capabilities.logs_supported && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                            {copy.output}
                          </span>
                          <button
                            type="button"
                            disabled={outputState?.loading}
                            onClick={() => void loadOutput(task.id)}
                            className="inline-flex items-center gap-1 text-[10px] font-medium text-primary hover:underline disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`size-2.5 ${outputState?.loading ? 'animate-spin' : ''}`}
                            />
                            <span>{copy.refresh}</span>
                          </button>
                        </div>

                        {outputState?.loading ? (
                          <div className="flex items-center gap-1.5 py-2 text-[11px] text-muted-foreground">
                            <Loader2 className="size-3 animate-spin" />
                            <span>{copy.loadingOutput}</span>
                          </div>
                        ) : outputState?.error ? (
                          <div className="rounded border border-border bg-background px-2 py-1.5 text-[11px] text-muted-foreground">
                            {outputState.error}
                          </div>
                        ) : outputState?.content ? (
                          <pre className="max-h-56 overflow-auto rounded border border-border bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground">
                            {outputState.content}
                          </pre>
                        ) : (
                          <div className="rounded border border-border bg-background px-2 py-1.5 text-[11px] text-muted-foreground">
                            {copy.outputEmpty}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
