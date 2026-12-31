// frontend/packages/core/src/stores/messageStore.ts
//
// All persisted Message values mirror cubeloop's pydantic dump shape — content is
// always a list of typed blocks (text / thinking / tool_call), and cubeplex-
// specific extras (attachments, memory snapshots, citations, subagent_events)
// ride inside `metadata`. The store builds the same shape on the streaming
// path so the in-memory view matches what bootstrap returns.
import { create } from 'zustand'
import type {
  AgentEvent,
  ArtifactEventData,
  AssistantMessage as AssistantMessageType,
  BackgroundTask,
  BackgroundTaskEvent,
  BackgroundTaskEventPage,
  BackgroundTaskSummary,
  ContentBlock,
  ErrorEventData,
  FailoverEvent,
  RetryEvent,
  RunControlStatus,
  Message,
  ReasoningEvent,
  TextDeltaEvent,
  StopAllStatus,
  ReasoningControl,
  TodoItem,
  ToolCallDeltaEvent,
  ToolCallEvent,
  ToolCallRef,
  ToolResultEvent,
  NestedStep,
  ToolResultMessage as ToolResultMessageType,
  UserMessage as UserMessageType,
} from '../types'
import {
  getTextContent,
  mergeNestedSteps,
  nestedStepsFromDetails,
  toolTimingFromDetails,
} from '../types'

import type { ApiClient } from '../api'
import {
  ApiError,
  cancelActiveRun,
  cancelSteer,
  getAdmittedRunId,
  getConversationBootstrap,
  getConversationExecutionGeneration,
  getHistoryWindow,
  listBackgroundTaskEvents,
  listBackgroundTasks,
  stopAllConversationWork,
  stopBackgroundTask as requestBackgroundTaskStop,
  steerRun,
  streamMessages,
  streamRun,
} from '../api'
import {
  canAutoOpenBrowserPanel,
  canAutoOpenFilePreview,
  isBrowserToolCall,
  isWriteOrEditTool,
  shouldAutoOpenArtifactPreview,
  shouldAutoOpenBrowserPreview,
  shouldAutoOpenFilePreview,
} from '../lib/autoOpenPreview'
import { useArtifactStore } from './artifactStore'
import { useAuthStore } from './authStore'
import { useCitationStore } from './citationStore'
import { useConversationStore } from './conversationStore'
import { usePanelStore } from './panelStore'
import {
  clearUnreadStorage,
  dropLegacyUnreadStorage,
  loadUnreadMap,
  publishClear,
  publishMark,
  saveUnreadMap,
  subscribeUnreadSync,
  unreadMapsEqual,
  type UnreadConversationIds,
  type UnreadRemoteEvent,
} from './conversationUnreadSync'

const YIELD_EVERY = 200
const injectedSteerIds = new Set<string>()

// Payload carried by the `injected_message` SSE event. `sender_*` are present
// only for group-chat messages and drive the live SenderBadge.
type InjectedMessageData = {
  content: string
  steer_id: string
  sender_user_id?: string
  sender_display_name?: string
  source?: string
  notice_id?: string
  execution_generation?: number
}

function yieldToEventLoop(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (sched && typeof sched.yield === 'function') return sched.yield()
  return new Promise((resolve) => setTimeout(resolve))
}

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30000

function browserIsOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

function reconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 1), RECONNECT_MAX_MS)
}

function waitForReconnect(
  attempt: number,
  signal?: AbortSignal,
  isStale?: () => boolean,
): Promise<void> {
  const delay = reconnectDelayMs(attempt)
  return new Promise((resolve, reject) => {
    if (signal?.aborted || isStale?.()) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      window.clearInterval(poll)
      signal?.removeEventListener('abort', onAbort)
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onWake)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible)
      }
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => finish(new DOMException('Aborted', 'AbortError'))
    const onWake = () => finish()
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') finish()
    }
    const timer = window.setTimeout(onWake, delay)
    const poll = window.setInterval(() => {
      if (signal?.aborted || isStale?.()) onAbort()
    }, 50)
    signal?.addEventListener('abort', onAbort)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onWake)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisible)
    }
  })
}

export interface AgentStream {
  text: string
  toolCalls: ToolCallEvent[]
  toolResults: ToolResultEvent[]
  thinking: string
  blocks: ContentBlock[]
  name: string | null
}

export interface PendingConfirm {
  question_id: string
  command: string
  matched_pattern: string | null
  timeout_seconds: number | null
  requestedAt: number
  /**
   * Run id that owns the pending request. Needed by the answer-submit route
   * to recover the right run on resume — populated from the live SSE
   * ``currentRunId`` or the bootstrap ``pending_hitl`` payload.
   */
  run_id: string
  actor_user_id?: string | null
  actor_display_name?: string | null
}

export interface PendingAsk {
  question_id: string
  questions: import('../types/events').AskQuestion[]
  timeout_seconds: number | null
  requestedAt: number
  /** Run id that owns the pending request. See ``PendingConfirm.run_id``. */
  run_id: string
  actor_user_id?: string | null
  actor_display_name?: string | null
}

export type RunLifecycle = 'idle' | 'running' | 'paused_hitl' | 'resuming_hitl' | 'stopping'

/** Browser-to-run SSE pipe. Independent of whether the worker is still running. */
export type StreamConnection = 'connected' | 'reconnecting' | 'disconnected' | null

export interface PendingSteer {
  steerId: string
  text: string
  state: 'submitting' | 'queued' | 'dispatched' | 'failed'
  createdAt: string
}

function failedPendingSteers(state: MessageStore, conversationId: string): PendingSteer[] {
  if (state.cancellingConversationIds[conversationId]) {
    return state.pendingSteers[conversationId] ?? []
  }
  return (state.pendingSteers[conversationId] ?? []).map((pending) => ({
    ...pending,
    state: 'failed',
  }))
}

export interface MessageStore {
  messages: Record<string, Message[]>
  /** Per-conversation bootstrap state for the initial history window. */
  loadingMessagesByConv: Record<string, boolean>
  bootstrapEtags: Record<string, string | null>
  pendingSteers: Record<string, PendingSteer[]>
  backgroundTasks: Record<string, BackgroundTask[]>
  backgroundEvents: Record<string, BackgroundTaskEvent[]>
  backgroundEventCursor: Record<string, string | null>
  backgroundEventsHasMore: Record<string, boolean>
  backgroundSummary: Record<string, BackgroundTaskSummary>
  executionGeneration: Record<string, number>
  stopAllStatus: Record<string, StopAllStatus | null>
  runControl: Record<string, RunControlStatus | null>
  refreshingBackground: Record<string, true>
  backgroundRefreshError: Record<string, string | null>
  runLifecycle: Record<string, RunLifecycle>
  streamAgents: Record<string, AgentStream> // "main" or "subagent:xxx"
  isStreaming: boolean
  streamingConversationId: string | null
  currentRunId: string | null
  /** Client request identity used to recover only this tab's admitted run. */
  pendingRunClientMessageId: string | null
  /** Live SSE pipe for the owned run. Null when no client is attached. */
  streamConnection: StreamConnection
  /** Set by the answer handlers to tell the next bootstrap "don't re-seed
   * pendingAsk for this question; we just answered it, the backend's
   * `save_pending_request(None)` may not have committed yet." Cleared
   * whenever a new HITL request becomes active. */
  lastAnsweredAskQuestionId: string | null
  lastResolvedSandboxQuestionId: string | null
  lastAppliedEventId: string | null
  statusPhase: string | null
  errors: Record<string, { runId: string; data: ErrorEventData } | null>
  lastRunStatus: 'stale' | null
  /** Latest write_todos list for each conversation. Keyed so a switch or a
   * 304 bootstrap cannot show another thread's plan. */
  todosByConversation: Record<string, TodoItem[]>
  /** Bumps only when a live write_todos call is applied. Bootstrap restores
   * the list without bumping, so a cold load does not look like a new plan. */
  todoLiveNonceByConversation: Record<string, number>
  toolStartedMap: Record<string, number>
  toolResultMap: Record<
    string,
    {
      content: string
      receivedAt: number
      startedAt?: number
      contentType?: string
      details?: unknown
      nestedSteps?: NestedStep[]
    }
  >
  turnUsage: Record<string, import('../types').TurnUsage | null>
  sessionUsage: Record<string, import('../types').SessionUsage | null>
  contextWindow: Record<string, number | null>
  contextTokens: Record<string, number | null>
  pendingConfirmMap: Record<string, PendingConfirm>
  pendingAsk: PendingAsk | null
  /** Conversations whose accepted cancel request is still releasing its active-run slot. */
  cancellingConversationIds: Record<string, true>
  /**
   * Per-conversation list of ``model_failover`` SSE events. Appended as
   * the events arrive so ``MessageList`` can render an inline banner at
   * the point in the stream where the failover happened. Not persisted —
   * cleared with the rest of the in-flight stream state on send / cancel.
   */
  failoverEvents: Record<string, FailoverEvent[]>
  /**
   * Latest ``model_retry`` per conversation. Replaced in place (not
   * appended) so the banner shows the current wait, not a stack of
   * attempts. Cleared on failover, productive tokens, send, and cancel.
   */
  retryEvents: Record<string, RetryEvent | null>
  /** Per-conversation cursor into ``cubepi_messages.seq`` of the oldest message
   *  currently held in ``messages[conversationId]``. Pass as ``before_seq`` when
   *  the user scrolls up. ``null`` means the conversation is empty. */
  oldestSeqByConv: Record<string, number | null>
  /** Per-conversation flag: is there anything older than ``oldestSeqByConv``? */
  hasMoreByConv: Record<string, boolean>
  /** Backscroll-in-flight guard so a click-spam on "Load earlier" only fires once. */
  loadingOlderByConv: Record<string, boolean>
  /**
   * Conversations with an unread agent completion while the user was away.
   * Browser-local only (localStorage + BroadcastChannel multi-tab); not server-backed.
   */
  unreadConversationIds: UnreadConversationIds

  loadMessages(
    client: ApiClient,
    conversationId: string,
    options?: {
      force?: boolean
      conditional?: boolean
      throwOnError?: boolean
      preserveLoadedHistory?: boolean
      preserveOtherConversationStream?: boolean
      expectedRunId?: string
      prefetchedBootstrap?: Awaited<ReturnType<typeof getConversationBootstrap>>
    },
  ): Promise<void>
  /** Fetch one older window using ``oldestSeqByConv[conversationId]`` as the
   *  cursor and prepend it to ``messages[conversationId]``. Noop when already
   *  in flight, when ``hasMore`` is false, or when no cursor is set yet. */
  loadOlderMessages(client: ApiClient, conversationId: string): Promise<void>
  /** Repeatedly fetch older windows until ``oldestSeqByConv[conversationId]``
   *  reaches ``targetSeq`` or there is no more history. Used by the search
   *  deep-link path to make ``#msg-<seq>`` anchors reachable even when the
   *  requested message lives below the bootstrap tail. Pass ``signal`` to
   *  stop the loop when the user navigates away mid-walk. */
  loadOlderUntilSeq(
    client: ApiClient,
    conversationId: string,
    targetSeq: number,
    signal?: AbortSignal,
  ): Promise<void>
  send(
    client: ApiClient,
    conversationId: string,
    content: string,
    attachmentIds?: string[],
    attachments?: import('../types').MessageAttachment[],
    options?: { model_key?: string | null; reasoning?: ReasoningControl | null },
  ): Promise<void>
  /**
   * Append a ``model_failover`` event to the conversation's banner list.
   * Exposed as a public action so the SSE consumer in this store and any
   * future replay path (bootstrap, history) can share one entry point.
   */
  appendFailoverEvent(conversationId: string, event: FailoverEvent): void
  setRetryEvent(conversationId: string, event: RetryEvent): void
  clearRetryEvent(conversationId: string): void
  /**
   * Append a single history message (e.g. compaction marker from /compact)
   * without starting a run. Idempotent when the same ``id`` already exists.
   */
  appendHistoryMessage(conversationId: string, message: Message): void
  refreshBackground(client: ApiClient, conversationId: string): Promise<void>
  loadMoreBackgroundEvents(client: ApiClient, conversationId: string): Promise<void>
  stopTask(client: ApiClient, conversationId: string, taskId: string): Promise<void>
  stopAllWork(client: ApiClient, conversationId: string): Promise<void>
  cancelStream(client: ApiClient, conversationId: string): Promise<void>
  steer(client: ApiClient, conversationId: string, content: string): Promise<boolean>
  cancelSteer(client: ApiClient, conversationId: string, steerId: string): Promise<boolean>
  __commitTurnAndInject(conversationId: string, data: InjectedMessageData): void
  clearStream(): void
  clearLastRunStatus(): void
  /**
   * Hydrate per-conversation run lifecycle from server-listed conversations
   * (e.g. ``GET /conversations`` or topic detail) without clobbering an
   * in-flight local stream or cancel transition.
   */
  syncConversationRunStatuses(
    conversations: ReadonlyArray<{
      id: string
      active_run_status?: 'running' | 'paused_hitl' | null
    }>,
  ): void
  /**
   * Apply a live ``conversation_run_status`` event from the user event SSE
   * stream, updating ``runLifecycle`` and marking unread on away completion.
   */
  applyConversationRunStatusEvent(payload: {
    conversation_id: string
    run_id: string
    status: 'running' | 'paused_hitl' | 'completed' | 'failed' | 'cancelled'
  }): void
  /** Mark a conversation unread (local + multi-tab publish). Idempotent. */
  markUnread(conversationId: string): void
  /** Clear unread for a conversation (local + multi-tab publish). Idempotent. */
  clearUnread(conversationId: string): void
  /** Drop all in-memory unread (and optionally clear scoped storage). */
  resetUnread(options?: { clearStorage?: boolean }): void
  /** Apply a remote multi-tab event (no re-broadcast of the same op). */
  __applyUnreadRemote(event: UnreadRemoteEvent): void
  /**
   * Test-only: restore first-hydrate merge semantics and empty unread state
   * (module-level bind flags are otherwise sticky across tests).
   */
  __resetUnreadSessionForTests(): void
  /** Test hook: apply a single AgentEvent synchronously */
  __applyEvent(event: AgentEvent): void
}

function currentUnreadUserId(): string | null {
  return useAuthStore.getState().user?.id ?? null
}

/** True when the user is not focused on this conversation's chat surface. */
export function isAwayFromConversation(conversationId: string): boolean {
  const activeId = useConversationStore.getState().activeId
  if (activeId !== conversationId) return true
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true
  return false
}

/**
 * Shared terminalization side-effect: if the user is away, mark unread.
 * Do not call from HITL pause (`finalizePausedStream`).
 */
function maybeMarkUnreadOnTerminal(get: () => MessageStore, conversationId: string): void {
  if (isAwayFromConversation(conversationId)) {
    get().markUnread(conversationId)
  }
}

let activeStreamController: AbortController | null = null

/**
 * Shared streaming flags (`isStreaming`, `streamingConversationId`,
 * `streamAgents`, …) belong to at most one conversation at a time. When send
 * on B aborts A, a late terminal/error path for A must not wipe B's flags or
 * commit B's in-flight `streamAgents` into A's history.
 */
function ownsStreamingConversation(state: MessageStore, conversationId: string): boolean {
  return state.streamingConversationId === conversationId
}

function withoutConversationFlag(
  flags: Record<string, true>,
  conversationId: string,
): Record<string, true> {
  if (!flags[conversationId]) return flags
  const next = { ...flags }
  delete next[conversationId]
  return next
}

function mergeBackgroundEventPage(
  currentItems: BackgroundTaskEvent[],
  currentCursor: string | null | undefined,
  currentHasMore: boolean | undefined,
  page: BackgroundTaskEventPage,
): {
  items: BackgroundTaskEvent[]
  cursor: string | null
  hasMore: boolean
} {
  const currentIds = new Set(currentItems.map((event) => event.id))
  const pageOverlapsCurrent = page.items.some((event) => currentIds.has(event.id))
  const items = [
    ...new Map(
      [...currentItems, ...page.items]
        .sort((left, right) => left.revision - right.revision)
        .map((event) => [event.id, event]),
    ).values(),
  ]

  if (currentHasMore === undefined) {
    return { items, cursor: page.next_cursor, hasMore: page.has_more }
  }
  if (currentHasMore) {
    return pageOverlapsCurrent
      ? { items, cursor: currentCursor ?? page.next_cursor, hasMore: true }
      : { items, cursor: page.next_cursor, hasMore: page.has_more }
  }
  if (page.has_more && !pageOverlapsCurrent) {
    return { items, cursor: page.next_cursor, hasMore: true }
  }
  return { items, cursor: null, hasMore: false }
}

const CANCEL_POLL_INTERVAL_MS = 500
const CANCEL_RUN_ID_WAIT_MS = 5_000
const CANCEL_STEER_MAX_ATTEMPTS = 10

async function waitForConversationIdle(
  client: ApiClient,
  conversationId: string,
  get: () => MessageStore,
): Promise<boolean> {
  while (get().cancellingConversationIds[conversationId]) {
    try {
      const { bootstrap } = await getConversationBootstrap(client, conversationId)
      if (
        bootstrap &&
        !bootstrap.active_run &&
        !bootstrap.pending_hitl &&
        !bootstrap.run_control?.cleanup_pending
      )
        return true
    } catch (err) {
      // Deleted/inaccessible conversations cannot accept another send. Other
      // failures are usually transient; retain the lock and retry instead of
      // exposing the exact 409 race this lifecycle guard exists to prevent.
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) return false
    }
    await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_INTERVAL_MS))
  }
  return false
}

function waitForPendingRunId(client: ApiClient, conversationId: string): Promise<string | null> {
  return new Promise((resolve) => {
    const clientMessageId = useMessageStore.getState().pendingRunClientMessageId
    let settled = false
    let unsubscribe = (): void => undefined
    let probeTimer: ReturnType<typeof setTimeout> | null = null
    const deadlineTimer = setTimeout(() => finish(null), CANCEL_RUN_ID_WAIT_MS)
    const finish = (runId: string | null): void => {
      if (settled) return
      settled = true
      if (probeTimer) clearTimeout(probeTimer)
      clearTimeout(deadlineTimer)
      unsubscribe()
      resolve(runId)
    }
    const inspect = (state: MessageStore): void => {
      if (state.streamingConversationId !== conversationId || !state.isStreaming) {
        finish(null)
        return
      }
      if (clientMessageId !== null && state.pendingRunClientMessageId !== clientMessageId) {
        finish(null)
        return
      }
      if (state.currentRunId) {
        finish(state.currentRunId)
      }
    }
    const probe = async (): Promise<void> => {
      if (settled) return
      try {
        const runId = clientMessageId
          ? await getAdmittedRunId(client, conversationId, clientMessageId)
          : null
        if (settled) return
        if (runId) {
          finish(runId)
          return
        }
      } catch {
        // The local subscription can still provide the run ID. Retry the
        // persisted lookup until the bounded deadline expires.
      }
      if (!settled) probeTimer = setTimeout(() => void probe(), CANCEL_POLL_INTERVAL_MS)
    }
    unsubscribe = useMessageStore.subscribe(inspect)
    inspect(useMessageStore.getState())
    if (!settled) void probe()
  })
}

async function reconcileAfterStop(
  client: ApiClient,
  conversationId: string,
  get: () => MessageStore,
): Promise<boolean> {
  while (get().cancellingConversationIds[conversationId]) {
    try {
      await get().loadMessages(client, conversationId, {
        force: true,
        preserveOtherConversationStream: true,
        throwOnError: true,
      })
      return true
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) return false
    }
    await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_INTERVAL_MS))
  }
  return false
}

/**
 * Persist an SSE artifact into the artifact store, and optionally open its
 * preview panel when the preference is on and the chat surface is focused.
 * History/bootstrap never emit these events — only live / reattach streams.
 *
 * Sync (no dynamic import) so focus cannot change between the gate check and
 * openArtifact. A newly saved artifact always becomes the current preview.
 */
function applyArtifactSseEvent(
  conversationId: string,
  artifact: ArtifactEventData['artifact'],
): void {
  if (!artifact) return
  useArtifactStore.getState().addOrUpdate(conversationId, artifact)
  const viewingId = useConversationStore.getState().viewingConversationId
  if (!shouldAutoOpenArtifactPreview(conversationId, viewingId)) return
  usePanelStore.getState().openArtifact(conversationId, artifact.id, 'auto')
}

/**
 * Open the sandbox browser tab when the agent starts driving the live browser.
 * Sync so focus cannot change between the gate check and openSandbox.
 */
function maybeAutoOpenBrowserPreview(
  conversationId: string | null,
  toolName: string,
  args: Record<string, unknown>,
): void {
  if (!conversationId) return
  if (!isBrowserToolCall(toolName, args)) return
  const viewingId = useConversationStore.getState().viewingConversationId
  if (!shouldAutoOpenBrowserPreview(conversationId, viewingId)) return
  const panel = usePanelStore.getState()
  if (!canAutoOpenBrowserPanel(panel.view)) return
  if (
    panel.view.type === 'sandbox' &&
    panel.view.initialTab === 'browser' &&
    !panel.view.initialFilePath
  ) {
    return
  }
  panel.openSandbox('browser')
}

/**
 * Open the write/edit file preview when the agent mutates a sandbox file.
 * Sync so focus cannot change between the gate check and openTool.
 */
function maybeAutoOpenFilePreview(
  conversationId: string | null,
  toolName: string,
  args: Record<string, unknown>,
  toolRef: ToolCallRef,
): void {
  if (!conversationId) return
  if (!isWriteOrEditTool(toolName)) return
  const viewingId = useConversationStore.getState().viewingConversationId
  if (!shouldAutoOpenFilePreview(conversationId, viewingId)) return
  const panel = usePanelStore.getState()
  if (panel.view.type === 'tool') {
    const current = panel.view.toolRef
    const sameId = Boolean(toolRef.tool_call_id) && current?.tool_call_id === toolRef.tool_call_id
    const sameIndex =
      !(toolRef.tool_call_id && current?.tool_call_id) &&
      toolRef.index != null &&
      current?.index === toolRef.index &&
      current?.agent_id === toolRef.agent_id
    if (sameId || sameIndex) {
      const hasArgs = Object.keys(args).length > 0
      if (hasArgs || (toolRef.tool_call_id && !current?.tool_call_id)) {
        usePanelStore.setState({
          view: {
            ...panel.view,
            toolName,
            toolArgs: hasArgs ? args : panel.view.toolArgs,
            toolRef,
          },
        })
      }
      return
    }
  }
  if (!canAutoOpenFilePreview(panel.view)) return
  panel.openTool(toolName, args, null, toolName, toolRef, undefined, 'auto')
}

/** Dedup map for ``loadMessages``: the page-level effect and ``<MessageList>``'s
 *  effect both fire on mount, but we only want one bootstrap fetch per open. */
const loadMessagesInFlight = new Map<
  string,
  { promise: Promise<void>; conditional: boolean; restricted: boolean }
>()

/** Dedup map for ``loadOlderMessages``: a user click on "Load earlier" and the
 *  ``loadOlderUntilSeq`` deep-link loop may both fire concurrently. Sharing
 *  the in-flight promise lets the loop ``await`` the click's fetch instead
 *  of short-circuiting without progress. */
const loadOlderInFlight = new Map<string, Promise<void>>()
const HISTORY_GAP_PAGE_SIZE = 500

const MAIN_AGENT_KEY = 'main'

function emptyStream(name: string | null = null): AgentStream {
  return { text: '', toolCalls: [], toolResults: [], thinking: '', blocks: [], name }
}

function timestampToMs(timestamp?: string): number {
  return timestamp ? new Date(timestamp).getTime() : Date.now()
}

function compareEventIds(left: string, right: string): number {
  const [leftMs, leftSeq] = left.split('-').map(Number)
  const [rightMs, rightSeq] = right.split('-').map(Number)
  if (leftMs !== rightMs) return leftMs - rightMs
  return leftSeq - rightSeq
}

function nextEventId(current: string | null, next?: string): string | null {
  if (!next) return current
  if (!current) return next
  return compareEventIds(next, current) > 0 ? next : current
}

let _idCounter = 0
function nextMessageId(prefix: string): string {
  _idCounter += 1
  return `${prefix}-${Date.now()}-${_idCounter}`
}

/**
 * cubeloop stores thinking timing as `started_at` in epoch seconds + `duration_ms`.
 * In-memory we normalize started_at to milliseconds so the renderer's
 * Date.now() math works without unit gymnastics. Idempotent: already-ms values
 * (anything > 1e12) pass through.
 */
function normalizeThinkingTiming(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.map((b) => {
    if (b.type !== 'thinking' || b.started_at == null) return b
    const ms = b.started_at < 1e12 ? b.started_at * 1000 : b.started_at
    return { ...b, started_at: ms }
  })
}

function normalizeMessages(messages: Message[], conversationId: string): Message[] {
  return messages.map((msg) => {
    // Checkpoint messages have a stable seq but no id. Keep React keys across refreshes.
    const withId = msg.id
      ? msg
      : {
          ...msg,
          id: msg.seq != null ? `history-${conversationId}-${msg.seq}` : nextMessageId(msg.role),
        }
    if (
      withId.role !== 'tool_result' &&
      Array.isArray(withId.content) &&
      withId.content.some((b) => b.type === 'thinking')
    ) {
      return { ...withId, content: normalizeThinkingTiming(withId.content) } as Message
    }
    return withId
  })
}

function reuseEqualValue<T>(current: T, next: T): T {
  return current === next || JSON.stringify(current) === JSON.stringify(next) ? current : next
}

function reuseHistoryMessages(current: Message[], next: Message[]): Message[] {
  const byId = new Map(current.map((message) => [message.id, message]))
  const shared = next.map((message) => {
    const previous = byId.get(message.id)
    return previous ? reuseEqualValue(previous, message) : message
  })
  return shared.length === current.length && shared.every((message, i) => message === current[i])
    ? current
    : shared
}

function assistantTextBlocks(message: Message): string[] {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return []
  const texts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) texts.push(trimmed)
    }
  }
  return texts
}

function assistantToolCallIds(message: Message): string[] {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return []
  const ids: string[] = []
  for (const block of message.content) {
    if (block.type === 'tool_call' && block.id) ids.push(block.id)
  }
  return ids
}

function consumePersistedRunlessAssistant(
  message: Message,
  tailAssistantToolCallIds: ReadonlySet<string>,
  tailAssistantTextCounts: Map<string, number>,
): boolean {
  if (message.role !== 'assistant' || typeof message.run_id === 'string') return false
  const toolIds = assistantToolCallIds(message)
  const texts = assistantTextBlocks(message)
  if (toolIds.length === 0 && texts.length === 0) return false
  if (toolIds.some((id) => !tailAssistantToolCallIds.has(id))) return false
  const needed = new Map<string, number>()
  for (const text of texts) needed.set(text, (needed.get(text) ?? 0) + 1)
  for (const [text, count] of needed) {
    if ((tailAssistantTextCounts.get(text) ?? 0) < count) return false
  }
  for (const [text, count] of needed) {
    tailAssistantTextCounts.set(text, (tailAssistantTextCounts.get(text) ?? 0) - count)
  }
  return true
}

function mergeHistoryTail(current: Message[], tail: Message[]): Message[] {
  const currentIds = new Set(current.map((message) => message.id))
  const currentSeqs = new Set(
    current.flatMap((message) => (message.seq === undefined ? [] : [message.seq])),
  )
  const currentLocalAssistantRunIds = new Set(
    current.flatMap((message) =>
      message.seq === undefined &&
      message.role === 'assistant' &&
      typeof message.run_id === 'string'
        ? [message.run_id]
        : [],
    ),
  )
  const tailIds = new Set(tail.map((message) => message.id))
  const tailSeqs = new Set(
    tail.flatMap((message) => (message.seq === undefined ? [] : [message.seq])),
  )
  const tailToolResultIds = new Set(
    tail.flatMap((message) =>
      message.role === 'tool_result' && message.tool_call_id ? [message.tool_call_id] : [],
    ),
  )
  const tailAssistantToolCallIds = new Set<string>()
  const tailAssistantTextCounts = new Map<string, number>()
  const persistedCounterparts = new Map<string, number>()
  for (const message of tail) {
    const key = historyCounterpartKey(message)
    if (key !== null) persistedCounterparts.set(key, (persistedCounterparts.get(key) ?? 0) + 1)
    for (const id of assistantToolCallIds(message)) tailAssistantToolCallIds.add(id)
    const isNewTailRow =
      !currentIds.has(message.id) && (message.seq === undefined || !currentSeqs.has(message.seq))
    const ownedByLocalRun =
      typeof message.run_id === 'string' && currentLocalAssistantRunIds.has(message.run_id)
    if (isNewTailRow && !ownedByLocalRun) {
      for (const text of assistantTextBlocks(message)) {
        tailAssistantTextCounts.set(text, (tailAssistantTextCounts.get(text) ?? 0) + 1)
      }
    }
  }
  const retained: Message[] = []
  // Bootstrap returns the newest history page. Match repeated identities from
  // the end so a partial tail page replaces the latest local turn, not an
  // earlier turn from the same run.
  for (let index = current.length - 1; index >= 0; index -= 1) {
    const message = current[index]
    if (tailIds.has(message.id) || (message.seq !== undefined && tailSeqs.has(message.seq))) {
      continue
    }
    if (message.seq !== undefined) {
      retained.push(message)
      continue
    }
    const key = historyCounterpartKey(message)
    if (key === null) {
      if (
        message.role === 'tool_result' &&
        message.tool_call_id &&
        tailToolResultIds.has(message.tool_call_id)
      ) {
        continue
      }
      if (
        consumePersistedRunlessAssistant(message, tailAssistantToolCallIds, tailAssistantTextCounts)
      ) {
        continue
      }
      retained.push(message)
      continue
    }
    const remaining = persistedCounterparts.get(key) ?? 0
    if (remaining === 0) {
      retained.push(message)
      continue
    }
    persistedCounterparts.set(key, remaining - 1)
  }
  return sortHistoryMessages([...retained.reverse(), ...tail])
}

async function fillHistoryGap(
  client: ApiClient,
  conversationId: string,
  current: Message[],
  tail: Message[],
): Promise<Message[]> {
  const currentSeqs = current.flatMap((message) => (message.seq === undefined ? [] : [message.seq]))
  const tailSeqs = tail.flatMap((message) => (message.seq === undefined ? [] : [message.seq]))
  if (currentSeqs.length === 0 || tailSeqs.length === 0) return tail

  const currentNewest = Math.max(...currentSeqs)
  let cursor = Math.min(...tailSeqs)
  if (cursor <= currentNewest) return tail

  let bridge: Message[] = []
  const visitedCursors = new Set<number>()
  while (cursor > currentNewest && !visitedCursors.has(cursor)) {
    visitedCursors.add(cursor)
    const page = await getHistoryWindow(client, conversationId, {
      beforeSeq: cursor,
      limit: HISTORY_GAP_PAGE_SIZE,
    })
    bridge = [...normalizeMessages(page.messages, conversationId), ...bridge]
    if (page.oldest_seq === null || page.oldest_seq >= cursor || !page.has_more) break
    cursor = page.oldest_seq
  }
  return [...bridge, ...tail]
}

function historyCounterpartKey(message: Message): string | null {
  const boundary = compactionBoundary(message)
  if (boundary !== null) return JSON.stringify(['compaction', boundary])
  if (message.role === 'user' && message.metadata?.source === 'background_task') {
    const noticeId = message.metadata.notice_id ?? message.metadata.steer_id
    if (typeof noticeId === 'string' && noticeId) {
      return JSON.stringify(['background-notice', noticeId])
    }
  }
  const steerId = message.role === 'user' ? message.metadata?.steer_id : undefined
  if (typeof steerId === 'string') return JSON.stringify(['steer', steerId])
  const clientMessageId = message.role === 'user' ? message.metadata?.client_message_id : undefined
  if (typeof clientMessageId === 'string') {
    return JSON.stringify(['client-message', clientMessageId])
  }
  if (typeof message.run_id !== 'string') return null
  if (message.role === 'tool_result') {
    return JSON.stringify([message.run_id, message.role, message.tool_call_id])
  }
  if (message.role === 'assistant') {
    return JSON.stringify([message.run_id, message.role])
  }
  return JSON.stringify([message.run_id, message.role, message.content])
}

function compactionBoundary(message: Message): number | null {
  if (message.role !== 'user') return null
  const meta = message.metadata
  if (!meta || meta.synthetic !== true) return null
  if (meta.synthetic_source !== 'compaction' && meta.kind !== 'compaction') return null
  const compaction = meta.compaction
  if (!compaction || typeof compaction !== 'object' || !('boundary' in compaction)) return null
  return typeof compaction.boundary === 'number' ? compaction.boundary : null
}

function sortHistoryMessages(messages: Message[]): Message[] {
  if (messages.every((message) => message.seq !== undefined)) {
    return messages.sort((left, right) => (left.seq as number) - (right.seq as number))
  }
  const sequenced = messages
    .filter((message) => message.seq !== undefined)
    .sort((left, right) => (left.seq as number) - (right.seq as number))
  const unsequenced = messages
    .filter((message) => message.seq === undefined)
    .sort((left, right) => (left.timestamp ?? Infinity) - (right.timestamp ?? Infinity))
  if (sequenced.length === 0) return unsequenced
  if (unsequenced.length === 0) return sequenced

  // Interleave unsequenced messages by timestamp while keeping sequenced rows
  // strictly in seq order. A single null-timestamp row (e.g. a synthetic todo
  // reminder or steer) inherits the previous sequenced timestamp instead of
  // forcing all unsequenced items to the very end of the transcript.
  const effectiveTs: number[] = new Array(sequenced.length)
  let lastTs = -Infinity
  for (let i = 0; i < sequenced.length; i += 1) {
    const ts = sequenced[i].timestamp
    if (ts != null) lastTs = ts
    effectiveTs[i] = lastTs
  }

  const merged: Message[] = []
  let seqIdx = 0
  for (const item of unsequenced) {
    const ts = item.timestamp ?? Infinity
    while (seqIdx < sequenced.length && effectiveTs[seqIdx] <= ts) {
      merged.push(sequenced[seqIdx])
      seqIdx += 1
    }
    merged.push(item)
  }
  while (seqIdx < sequenced.length) {
    merged.push(sequenced[seqIdx])
    seqIdx += 1
  }
  return merged
}

/** Finalize the last thinking block's duration if switching to a different block type */
function finalizeLastThinking(blocks: ContentBlock[]): ContentBlock[] {
  const last = blocks[blocks.length - 1]
  if (last?.type === 'thinking' && last.started_at && !last.duration_ms) {
    const updated = [...blocks]
    updated[updated.length - 1] = { ...last, duration_ms: Date.now() - last.started_at }
    return updated
  }
  return blocks
}

/** Append content to blocks, merging with the last block of the same type. */
function appendThinkingBlock(
  blocks: ContentBlock[],
  delta: string,
  startedAt: number,
): ContentBlock[] {
  const last = blocks[blocks.length - 1]
  if (last && last.type === 'thinking') {
    const updated = [...blocks]
    updated[updated.length - 1] = { ...last, thinking: last.thinking + delta }
    return updated
  }
  return [
    ...finalizeLastThinking(blocks),
    { type: 'thinking', thinking: delta, started_at: startedAt },
  ]
}

function appendTextBlock(blocks: ContentBlock[], delta: string): ContentBlock[] {
  const last = blocks[blocks.length - 1]
  if (last && last.type === 'text') {
    const updated = [...blocks]
    updated[updated.length - 1] = { ...last, text: last.text + delta }
    return updated
  }
  return [...finalizeLastThinking(blocks), { type: 'text', text: delta }]
}

function appendToolCallBlock(
  blocks: ContentBlock[],
  name: string,
  args: Record<string, unknown>,
  toolCallId: string,
): ContentBlock[] {
  const finalized = finalizeLastThinking(blocks)
  const exactMatchIndex = finalized.findIndex(
    (block) => block.type === 'tool_call_streaming' && block.tool_call_id === toolCallId,
  )
  // Fallback: streaming block whose id was never populated (name='' when the first delta
  // didn't carry identity fields) also qualifies — but only when exactly one such slot
  // exists. With multiple unnamed slots we cannot tell which belongs to this completion,
  // so we leave them unmatched and let the idempotency guard below handle duplicates.
  let fallbackMatchIndex = -1
  let unnamedFallbackIndex = -1
  let unnamedFallbackCount = 0
  for (let i = finalized.length - 1; i >= 0; i--) {
    const block = finalized[i]
    if (block.type === 'tool_call_streaming' && block.tool_call_id === null) {
      if (block.name === name) {
        fallbackMatchIndex = i
        break
      }
      if (block.name === '') {
        unnamedFallbackCount++
        if (unnamedFallbackIndex === -1) {
          unnamedFallbackIndex = i
        }
      }
    }
  }
  const safeUnnamedFallback = unnamedFallbackCount === 1 ? unnamedFallbackIndex : -1
  const matchIndex =
    exactMatchIndex >= 0
      ? exactMatchIndex
      : fallbackMatchIndex >= 0
        ? fallbackMatchIndex
        : safeUnnamedFallback

  const nextBlocks =
    matchIndex >= 0 ? finalized.filter((_, index) => index !== matchIndex) : finalized

  // Guard: if no streaming block was found to replace, don't add a duplicate completed block.
  if (matchIndex < 0 && nextBlocks.some((b) => b.type === 'tool_call' && b.id === toolCallId)) {
    return nextBlocks
  }

  return [...nextBlocks, { type: 'tool_call', id: toolCallId, name, arguments: args }]
}

function normalizeTodoStatus(status: unknown): TodoItem['status'] {
  return status === 'in_progress' || status === 'blocked' || status === 'completed'
    ? status
    : 'pending'
}

function parseTodosFromToolCall(args: Record<string, unknown>): TodoItem[] | null {
  // A non-list is a malformed call. Returning null keeps the previous plan.
  // An empty list is a real clear.
  if (!Array.isArray(args.todos)) return null
  const todos: TodoItem[] = []

  for (const todo of args.todos) {
    if (!todo || typeof todo !== 'object') continue
    const raw = todo as { content?: unknown; status?: unknown }
    const description = typeof raw.content === 'string' ? raw.content.trim() : ''
    if (!description) continue
    todos.push({
      id: null,
      description,
      status: normalizeTodoStatus(raw.status),
    })
  }

  return todos
}

function buildPendingUserMessage(runId: string, content: string): UserMessageType {
  return {
    id: `pending-${runId}`,
    role: 'user',
    content: [{ type: 'text', text: content }],
    timestamp: Date.now() / 1000,
    run_id: runId,
    metadata: {},
  }
}

/**
 * History returned by `/bootstrap` may not yet contain the active run's
 * user message if cubeloop's checkpointer is briefly behind the Redis
 * stream — append a placeholder so the user's prompt renders without
 * waiting for the next poll. Anything else in `messages` reflects
 * cubeloop's committed log; the SSE reattach is cursor'd past
 * `active_run.last_event_id` so the stream will not replay history,
 * which means there is nothing to trim from the tail.
 *
 * `startedAt` (ISO from the run record) disambiguates a same-content
 * user message from a prior turn; we only bind to a history entry
 * created at or after the run was claimed.
 */
export function trimHistoryForActiveRun(
  messages: Message[],
  runId: string,
  content: string,
  startedAt: string | null,
): Message[] {
  const startedAtMs = startedAt ? Date.parse(startedAt) : NaN
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'user') continue
    const msgMs = msg.timestamp != null ? msg.timestamp * 1000 : NaN
    if (Number.isFinite(startedAtMs) && Number.isFinite(msgMs) && msgMs < startedAtMs) {
      break
    }
    if (getTextContent(msg) === content) return messages
    // Not the original (e.g. a steer turn) — keep scanning back.
  }
  return [...messages, buildPendingUserMessage(runId, content)]
}

function hydrateCitationsFromHistory(conversationId: string, messages: Message[]): void {
  for (const msg of messages) {
    if (msg.role !== 'tool_result') continue
    // CitationMiddleware persists citations on ToolResultMessage.details
    // (cubeplex/middleware/citation.py:169 — AfterToolCallResult(details={"citations": [...]})).
    // metadata.citations only exists for in-memory finalized messages.
    const details = msg.details as
      { citations?: import('../types').CitationData[] } | null | undefined
    const citations = details?.citations ?? msg.metadata?.citations
    if (citations && citations.length > 0) {
      useCitationStore.getState().loadCitations(conversationId, citations)
    }
  }
}

function toolResultsFromHistory(messages: Message[]): MessageStore['toolResultMap'] {
  const results: MessageStore['toolResultMap'] = {}
  for (const message of messages) {
    if (message.role !== 'tool_result' || !message.tool_call_id) continue
    const timing = toolTimingFromDetails(message.details)
    results[message.tool_call_id] = {
      content: message.content
        .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join(''),
      receivedAt: timing.receivedAt ?? (message.timestamp ?? 0) * 1000,
      startedAt: timing.startedAt,
      details: message.details,
      nestedSteps: nestedStepsFromDetails(message.details),
    }
  }
  return results
}

/**
 * Batched state updater: collects multiple set() calls within a single microtask
 * and flushes them as one Zustand update. This prevents N SSE events arriving in
 * one chunk from causing N separate re-renders.
 */
function createBatcher(set: (updater: (s: MessageStore) => Partial<MessageStore>) => void) {
  let pending: Array<(s: MessageStore) => Partial<MessageStore>> = []
  let scheduled = false

  const flush = () => {
    if (pending.length === 0) return
    const batch = pending
    pending = []
    scheduled = false
    set((state) => {
      let merged = state
      for (const fn of batch) {
        merged = { ...merged, ...fn(merged) }
      }
      return merged
    })
  }

  const batchedSet = (updater: (s: MessageStore) => Partial<MessageStore>) => {
    pending.push(updater)
    if (!scheduled) {
      scheduled = true
      queueMicrotask(flush)
    }
  }

  return { batchedSet, flush }
}

function applyStreamEvent(state: MessageStore, event: AgentEvent): Partial<MessageStore> {
  const eventId = event.event_id
  if (
    eventId &&
    state.lastAppliedEventId &&
    compareEventIds(eventId, state.lastAppliedEventId) <= 0
  ) {
    return {}
  }

  const agentKey = event.agent_id ?? MAIN_AGENT_KEY
  const lastAppliedEventId = nextEventId(state.lastAppliedEventId, eventId)
  const convId = state.streamingConversationId
  const shouldClearRetry =
    Boolean(convId) &&
    Boolean(convId && state.retryEvents[convId]) &&
    (event.type === 'text_delta' || event.type === 'reasoning' || event.type === 'tool_call')
  const resumesPausedStream =
    convId !== null &&
    !state.isStreaming &&
    !state.cancellingConversationIds[convId] &&
    (state.runLifecycle[convId] === 'paused_hitl' ||
      state.runLifecycle[convId] === 'resuming_hitl') &&
    (event.type === 'text_delta' ||
      event.type === 'reasoning' ||
      event.type === 'tool_call' ||
      event.type === 'tool_call_delta')
  const base = {
    ...(lastAppliedEventId ? { lastAppliedEventId } : {}),
    ...(shouldClearRetry && convId
      ? { retryEvents: { ...state.retryEvents, [convId]: null } }
      : {}),
    ...(resumesPausedStream && convId
      ? {
          isStreaming: true,
          runLifecycle: { ...state.runLifecycle, [convId]: 'running' as const },
        }
      : {}),
  }
  const streamAgentsBase =
    resumesPausedStream && !state.streamAgents[MAIN_AGENT_KEY]
      ? { ...state.streamAgents, [MAIN_AGENT_KEY]: emptyStream() }
      : state.streamAgents

  if (event.type === 'text_delta') {
    const e = event as TextDeltaEvent
    const prev = streamAgentsBase[agentKey] ?? emptyStream(event.agent_name)
    return {
      ...base,
      // Model output supersedes any build-phase hint (preparing /
      // loading_tools / starting / sandbox_creating) — clear so the
      // indicator falls back to the plain streaming dots.
      statusPhase: null,
      streamAgents: {
        ...streamAgentsBase,
        [agentKey]: {
          ...prev,
          text: prev.text + e.data.content,
          blocks: appendTextBlock(prev.blocks, e.data.content),
        },
      },
    }
  }

  // SSE event name stays `reasoning` for backend protocol compatibility; we map
  // it into a `thinking` block to match cubeloop's ThinkingContent.
  if (event.type === 'reasoning') {
    const e = event as ReasoningEvent
    const prev = streamAgentsBase[agentKey] ?? emptyStream(event.agent_name)
    return {
      ...base,
      streamAgents: {
        ...streamAgentsBase,
        [agentKey]: {
          ...prev,
          thinking: prev.thinking + e.data.content,
          blocks: appendThinkingBlock(prev.blocks, e.data.content, timestampToMs(event.timestamp)),
        },
      },
    }
  }

  if (event.type === 'tool_call') {
    const e = event as ToolCallEvent
    const prev = streamAgentsBase[agentKey] ?? emptyStream(event.agent_name)
    const existingStartedAt = state.toolStartedMap[e.data.tool_call_id]
    const parsedTodos =
      e.data.name === 'write_todos' ? parseTodosFromToolCall(e.data.arguments) : null
    const todoUpdate =
      parsedTodos !== null && convId !== null
        ? {
            todosByConversation: {
              ...state.todosByConversation,
              [convId]: parsedTodos,
            },
            todoLiveNonceByConversation: {
              ...state.todoLiveNonceByConversation,
              [convId]: (state.todoLiveNonceByConversation[convId] ?? 0) + 1,
            },
          }
        : {}
    maybeAutoOpenBrowserPreview(convId, e.data.name, e.data.arguments)
    maybeAutoOpenFilePreview(convId, e.data.name, e.data.arguments, {
      agent_id: event.agent_id,
      tool_call_id: e.data.tool_call_id,
      index: null,
    })

    return {
      ...base,
      ...todoUpdate,
      toolStartedMap: {
        ...state.toolStartedMap,
        [e.data.tool_call_id]:
          existingStartedAt ?? timestampToMs(e.data.started_at ?? event.timestamp),
      },
      streamAgents: {
        ...streamAgentsBase,
        [agentKey]: {
          ...prev,
          toolCalls: [...prev.toolCalls, e],
          blocks: appendToolCallBlock(
            prev.blocks,
            e.data.name,
            e.data.arguments,
            e.data.tool_call_id,
          ),
        },
      },
    }
  }

  if (event.type === 'tool_call_delta') {
    const e = event as ToolCallDeltaEvent
    const prev = streamAgentsBase[agentKey] ?? emptyStream(event.agent_name)
    const idx = e.data.index ?? 0
    if (e.data.name) {
      maybeAutoOpenFilePreview(
        convId,
        e.data.name,
        {},
        {
          agent_id: event.agent_id,
          tool_call_id: e.data.tool_call_id,
          index: e.data.index,
        },
      )
    }
    const blocks = [...prev.blocks]
    const startedAt = timestampToMs(event.timestamp)
    const nextToolStartedMap =
      e.data.tool_call_id && !state.toolStartedMap[e.data.tool_call_id]
        ? {
            ...state.toolStartedMap,
            [e.data.tool_call_id]: startedAt,
          }
        : state.toolStartedMap

    const existingIdx = blocks.findIndex(
      (block) =>
        block.type === 'tool_call_streaming' &&
        (block.tool_call_id && e.data.tool_call_id
          ? block.tool_call_id === e.data.tool_call_id
          : block.index === idx),
    )

    if (existingIdx >= 0) {
      const existing = blocks[existingIdx] as Extract<ContentBlock, { type: 'tool_call_streaming' }>
      blocks[existingIdx] = {
        ...existing,
        name: e.data.name || existing.name,
        args_text: existing.args_text + (e.data.args_delta || ''),
        tool_call_id: e.data.tool_call_id ?? existing.tool_call_id,
      }
      return {
        ...base,
        toolStartedMap: nextToolStartedMap,
        streamAgents: {
          ...streamAgentsBase,
          [agentKey]: { ...prev, blocks },
        },
      }
    }

    const finalized = finalizeLastThinking(blocks)
    finalized.push({
      type: 'tool_call_streaming',
      name: e.data.name ?? '',
      args_text: e.data.args_delta || '',
      tool_call_id: e.data.tool_call_id ?? null,
      index: idx,
    })
    return {
      ...base,
      toolStartedMap: nextToolStartedMap,
      streamAgents: {
        ...streamAgentsBase,
        [agentKey]: { ...prev, blocks: finalized },
      },
    }
  }

  if (event.type === 'nested_tool_call') {
    const data = event.data as {
      parent_tool_call_id?: string
      kind?: string
      name?: string
      phase?: string
      step_id?: string
      summary?: string
    }
    const parentId = data.parent_tool_call_id ?? ''
    if (!parentId) return base
    const current = state.toolResultMap[parentId]
    const step: NestedStep = {
      kind: data.kind ?? '',
      name: data.name ?? '',
      phase: data.phase ?? '',
      step_id: data.step_id ?? '',
      summary: data.summary ?? '',
    }
    const previous = current?.nestedSteps ?? []
    return {
      ...base,
      toolResultMap: {
        ...state.toolResultMap,
        [parentId]: {
          content: current?.content ?? '',
          receivedAt: current?.receivedAt ?? timestampToMs(event.timestamp),
          startedAt: current?.startedAt,
          contentType: current?.contentType,
          details: current?.details,
          nestedSteps: mergeNestedSteps([...previous, step]),
        },
      },
    }
  }

  if (event.type === 'tool_result') {
    const e = event as ToolResultEvent
    const tcId = e.data.tool_call_id ?? ''
    const newMap = { ...state.toolResultMap }
    if (tcId) {
      // Prefer TimestampMiddleware details (true tool wall clock) over the
      // SSE event stamp / client toolStartedMap, so live and reload match.
      const timing = toolTimingFromDetails(e.data.details)
      newMap[tcId] = {
        content: e.data.content,
        receivedAt: timing.receivedAt ?? timestampToMs(event.timestamp),
        startedAt:
          timing.startedAt ??
          state.toolStartedMap[tcId] ??
          (e.data.started_at ? timestampToMs(e.data.started_at) : undefined),
        contentType: e.data.content_type,
        details: e.data.details,
        nestedSteps:
          nestedStepsFromDetails(e.data.details) ?? state.toolResultMap[tcId]?.nestedSteps,
      }
    }

    // ask_user tool result (including timeout/error) means the ask is resolved.
    // The SSE dict key is "name" (runtime); TypeScript type says "tool_name" — cast to access it.
    const clearAsk =
      (e.data as unknown as { name?: string }).name === 'ask_user' ? { pendingAsk: null } : {}
    return {
      ...base,
      ...clearAsk,
      toolResultMap: newMap,
      streamAgents: {
        ...state.streamAgents,
        [agentKey]: {
          ...(state.streamAgents[agentKey] ?? emptyStream(event.agent_name)),
          toolResults: [...(state.streamAgents[agentKey]?.toolResults ?? []), e],
        },
      },
    }
  }

  if (event.type === 'status') {
    return {
      ...base,
      statusPhase: (event.data as { phase: string }).phase,
    }
  }

  if (event.type === 'artifact' || event.type === 'presented_file' || event.type === 'citation') {
    return base
  }

  if (event.type === 'sandbox_confirm_request') {
    const d = event.data as {
      question_id: string
      tool_call_id: string
      command: string
      matched_pattern: string | null
      timeout_seconds: number | null
      run_id?: string
      actor_user_id?: string | null
      actor_display_name?: string | null
    }
    if (!d.tool_call_id) return base
    // Live SSE: the active run drives this event. The event payload may not
    // carry run_id today, so fall back to the store's currentRunId (set when
    // the run was claimed). Empty string surfaces the failure mode if both
    // are absent rather than silently shipping a fake id.
    const runId = d.run_id ?? state.currentRunId ?? ''
    return {
      ...base,
      pendingConfirmMap: {
        ...state.pendingConfirmMap,
        [d.tool_call_id]: {
          question_id: d.question_id,
          command: d.command,
          matched_pattern: d.matched_pattern ?? null,
          timeout_seconds: d.timeout_seconds ?? null,
          requestedAt: event.timestamp ? new Date(event.timestamp).getTime() : Date.now(),
          run_id: runId,
          ...(d.actor_user_id != null ? { actor_user_id: d.actor_user_id } : {}),
          ...(d.actor_display_name != null ? { actor_display_name: d.actor_display_name } : {}),
        },
      },
      // Mirror ask_user_request: a fresh confirm question wipes the
      // "we just resolved the previous one" guard.
      lastResolvedSandboxQuestionId: null,
    }
  }

  if (event.type === 'sandbox_confirm_resolved') {
    const d = event.data as {
      question_id: string
      decision?: 'approve' | 'deny' | 'policy_overridden' | null
      reason?: string | null
    }
    const tcId = Object.entries(state.pendingConfirmMap).find(
      ([, v]) => v.question_id === d.question_id,
    )?.[0]
    if (!tcId) return base
    if (d.decision === 'policy_overridden') {
      // Synthetic resolve from the respond path: the org sandbox policy
      // changed during the pause, so the pending confirm was force-cleared.
      // No inline-note primitive exists in the message list today; the card
      // disappearance is the load-bearing UX. Surface a console warn so the
      // event is greppable in dev tools / Playwright traces (T15).
      console.warn('[sandbox_confirm_resolved] policy_overridden — pending cleared', {
        question_id: d.question_id,
        tool_call_id: tcId,
        reason: d.reason,
      })
    }
    const next = { ...state.pendingConfirmMap }
    delete next[tcId]
    return { ...base, pendingConfirmMap: next }
  }

  if (event.type === 'ask_user_request') {
    const d = event.data as {
      question_id: string
      questions: import('../types/events').AskQuestion[]
      timeout_seconds: number | null
      run_id?: string
      actor_user_id?: string | null
      actor_display_name?: string | null
    }
    if (state.pendingAsk?.question_id === d.question_id) return base // idempotent
    // See sandbox_confirm_request above for the run_id source-of-truth note.
    const runId = d.run_id ?? state.currentRunId ?? ''
    return {
      ...base,
      pendingAsk: {
        question_id: d.question_id,
        questions: d.questions,
        timeout_seconds: d.timeout_seconds ?? null,
        requestedAt: event.timestamp ? new Date(event.timestamp).getTime() : Date.now(),
        run_id: runId,
        ...(d.actor_user_id != null ? { actor_user_id: d.actor_user_id } : {}),
        ...(d.actor_display_name != null ? { actor_display_name: d.actor_display_name } : {}),
      },
      // Fresh question — drop the "we just answered the previous one" marker
      // so a subsequent bootstrap can seed THIS form if the page reloads
      // before the user gets to it.
      lastAnsweredAskQuestionId: null,
    }
  }

  if (event.type === 'ask_user_resolved') {
    const d = event.data as {
      question_id: string
      cancelled?: boolean
      reason?: string | null
    }
    if (state.pendingAsk?.question_id !== d.question_id) return base
    if (d.cancelled && d.reason === 'policy_overridden') {
      // Synthetic resolve from the respond path (T12): the org sandbox policy
      // changed during the pause, so the pending ask was force-cancelled.
      // See sandbox_confirm_resolved above for the inline-note caveat.
      console.warn('[ask_user_resolved] policy_overridden — pending cleared', {
        question_id: d.question_id,
        reason: d.reason,
      })
    }
    return { ...base, pendingAsk: null }
  }

  return base
}

function extractEventToolName(tr: ToolResultEvent): string {
  return tr.data.tool_name ?? (tr.data as unknown as { name?: string }).name ?? ''
}

function committedToolCallIdsFor(messages: readonly Message[] | undefined): Set<string> {
  const ids = new Set<string>()
  for (const msg of messages ?? []) {
    if (msg.role === 'tool_result' && msg.tool_call_id) {
      ids.add(msg.tool_call_id)
    }
  }
  return ids
}

/**
 * Build the assistant (+ tool) messages for a finished/interrupted turn from the
 * current streaming buckets. Pure — reads its inputs, allocates message ids, and
 * returns the pieces; the caller decides how to append them and clear state.
 * Returns `assistantMessage: null` when there is no main stream to finalize.
 */
function buildTurnMessages(
  agents: Record<string, AgentStream>,
  toolResultMap: MessageStore['toolResultMap'],
  turnUsage: import('../types').TurnUsage | null,
  stopReason: AssistantMessageType['stop_reason'] = 'stop',
  runId: string | null = null,
  errorMessage: string | null = null,
  committedToolCallIds?: ReadonlySet<string>,
): { assistantMessage: AssistantMessageType | null; toolMessages: ToolResultMessageType[] } {
  const mainStream = agents[MAIN_AGENT_KEY]
  if (!mainStream) return { assistantMessage: null, toolMessages: [] }

  const finalBlocks = finalizeLastThinking(mainStream.blocks).filter(
    (block) => block.type !== 'tool_call_streaming',
  )

  const usage = turnUsage
  const assistantMessage: AssistantMessageType = {
    id: nextMessageId('assistant'),
    role: 'assistant',
    content: finalBlocks,
    stop_reason: stopReason,
    usage: usage
      ? {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read_tokens: usage.cache_read_tokens,
          cache_write_tokens: usage.cache_write_tokens,
        }
      : null,
    timestamp: Date.now() / 1000,
    run_id: runId,
    metadata: {},
  }
  if (errorMessage !== null) assistantMessage.error_message = errorMessage

  const toolMessages: ToolResultMessageType[] = []

  // Collect subagent args so we can attach role/task to each subagent tool message.
  const subagentArgs: Record<string, { role?: string; task?: string }> = {}
  for (const block of finalBlocks) {
    if (block.type === 'tool_call' && block.name === 'subagent') {
      const args = block.arguments as { role?: string; task?: string }
      subagentArgs[`subagent:${block.id}`] = args
    }
  }

  // Persist main-agent tool results into history so the just-finished message
  // remains interactive after streamingConversationId clears. Deduplicate by
  // tool_call_id so streaming ToolExecutionUpdateEvent chunks collapse to the
  // single persisted checkpoint row, and skip subagent tool results only when
  // a dedicated child stream bucket exists (early errors / reattached streams
  // without child deltas still rely on the main-stream tool_result).
  const latestToolResults = new Map<string, ToolResultEvent>()
  for (const tr of mainStream.toolResults) {
    const tcId = tr.data.tool_call_id
    const toolName = extractEventToolName(tr)
    if (!tcId || committedToolCallIds?.has(tcId)) continue
    if (toolName === 'subagent' && Boolean(agents[`subagent:${tcId}`])) continue
    latestToolResults.set(tcId, tr)
  }
  for (const [tcId, tr] of latestToolResults) {
    const toolName = extractEventToolName(tr)
    const mapEntry = toolResultMap[tcId]
    const receivedAtMs =
      mapEntry?.receivedAt ?? (tr.timestamp ? new Date(tr.timestamp).getTime() : Date.now())
    toolMessages.push({
      id: nextMessageId('tool'),
      role: 'tool_result',
      content: [{ type: 'text', text: tr.data.content ?? mapEntry?.content ?? '' }],
      tool_call_id: tcId,
      tool_name: toolName,
      timestamp: receivedAtMs / 1000,
      run_id: runId,
      metadata: {},
      details: mapEntry?.details,
    })
  }

  for (const [key, agentStream] of Object.entries(agents)) {
    if (key === MAIN_AGENT_KEY) continue
    const toolCallId = key.startsWith('subagent:') ? key.slice(9) : key
    if (committedToolCallIds?.has(toolCallId)) continue
    const args = subagentArgs[key]
    const latestInnerToolResults = new Map<string, ToolResultEvent>()
    for (const tr of agentStream.toolResults) {
      const innerId = tr.data.tool_call_id
      if (!innerId) continue
      latestInnerToolResults.set(innerId, tr)
    }
    toolMessages.push({
      id: nextMessageId('tool'),
      role: 'tool_result',
      content: [{ type: 'text', text: agentStream.text || '' }],
      tool_call_id: toolCallId,
      tool_name: 'subagent',
      timestamp: Date.now() / 1000,
      run_id: runId,
      metadata: {
        subagent_events: {
          text: agentStream.text,
          tool_calls: agentStream.toolCalls.map((tc) => ({
            name: tc.data.name,
            arguments: tc.data.arguments,
            id: tc.data.tool_call_id,
            started_at: tc.data.started_at ?? (tc.timestamp || null),
          })),
          tool_results: [...latestInnerToolResults.entries()].map(([innerId, tr]) => {
            const mapEntry = toolResultMap[innerId]
            return {
              tool_name: extractEventToolName(tr),
              tool_call_id: innerId,
              content: tr.data.content ?? '',
              content_type: tr.data.content_type ?? mapEntry?.contentType ?? null,
              started_at: tr.data.started_at ?? null,
              completed_at: tr.timestamp || null,
            }
          }),
          thinking: agentStream.thinking,
          role: args?.role,
          task: args?.task,
        },
      },
    })
  }

  return { assistantMessage, toolMessages }
}

function errorMessageForAssistant(data: ErrorEventData): string {
  return typeof data.details === 'string' && data.details.trim() ? data.details : data.message
}

function buildErrorAssistantMessage(
  data: ErrorEventData,
  runId: string | null,
): AssistantMessageType {
  return {
    id: nextMessageId('assistant-error'),
    role: 'assistant',
    content: [],
    stop_reason: 'error',
    error_message: errorMessageForAssistant(data),
    usage: null,
    timestamp: Date.now() / 1000,
    run_id: runId,
    metadata: {},
  }
}

function appendErroredAssistantTurn(
  state: MessageStore,
  conversationId: string,
  data: ErrorEventData,
): Message[] {
  const runId = state.currentRunId
  const { assistantMessage, toolMessages } = buildTurnMessages(
    state.streamAgents,
    state.toolResultMap,
    state.turnUsage[conversationId] ?? null,
    'error',
    runId,
    errorMessageForAssistant(data),
    committedToolCallIdsFor(state.messages[conversationId]),
  )
  return [
    ...(state.messages[conversationId] ?? []),
    assistantMessage ?? buildErrorAssistantMessage(data, runId),
    ...toolMessages,
  ]
}

async function finalizeCompletedStream(
  get: () => MessageStore,
  set: (partial: Partial<MessageStore> | ((state: MessageStore) => Partial<MessageStore>)) => void,
  conversationId: string,
  stopReason: AssistantMessageType['stop_reason'] = 'stop',
): Promise<void> {
  // Superseded by another send — do not read/clear shared streamAgents or flags.
  const current = get()
  if (!ownsStreamingConversation(current, conversationId)) return

  const { assistantMessage, toolMessages } = buildTurnMessages(
    current.streamAgents,
    current.toolResultMap,
    current.turnUsage[conversationId] ?? null,
    stopReason,
    current.currentRunId,
    null,
    committedToolCallIdsFor(current.messages[conversationId]),
  )

  if (!assistantMessage) {
    set((state) => {
      if (!ownsStreamingConversation(state, conversationId)) {
        return {
          pendingSteers: {
            ...state.pendingSteers,
            [conversationId]: failedPendingSteers(state, conversationId),
          },
        }
      }
      return {
        isStreaming: false,
        runLifecycle: { ...state.runLifecycle, [conversationId]: 'idle' },
        pendingConfirmMap: {},
        pendingAsk: null,
        streamingConversationId: null,
        currentRunId: null,
        pendingRunClientMessageId: null,
        statusPhase: null,
        streamConnection: null,
        pendingSteers: {
          ...state.pendingSteers,
          [conversationId]: failedPendingSteers(state, conversationId),
        },
      }
    })
    maybeMarkUnreadOnTerminal(get, conversationId)
    return
  }

  set((state) => {
    if (!ownsStreamingConversation(state, conversationId)) {
      return {
        pendingSteers: {
          ...state.pendingSteers,
          [conversationId]: failedPendingSteers(state, conversationId),
        },
      }
    }
    return {
      messages: {
        ...state.messages,
        [conversationId]: [
          ...(state.messages[conversationId] ?? []),
          assistantMessage,
          ...toolMessages,
        ],
      },
      // Reset the in-flight stream now that the content lives in messages.
      // Leaving streamAgents populated forces MessageList's lastAssistantId
      // skip to fire — which can hide a DIFFERENT history assistant if the
      // resume turn's mainStream content arrives before cubeloop commits the
      // resume assistant to the message log.
      streamAgents: {},
      toolStartedMap: {},
      isStreaming: false,
      runLifecycle: { ...state.runLifecycle, [conversationId]: 'idle' },
      pendingConfirmMap: {},
      pendingAsk: null,
      streamingConversationId: null,
      currentRunId: null,
      pendingRunClientMessageId: null,
      statusPhase: null,
      streamConnection: null,
      pendingSteers: {
        ...state.pendingSteers,
        [conversationId]: failedPendingSteers(state, conversationId),
      },
    }
  })
  maybeMarkUnreadOnTerminal(get, conversationId)
}

async function finalizePausedStream(
  get: () => MessageStore,
  set: (partial: Partial<MessageStore> | ((state: MessageStore) => Partial<MessageStore>)) => void,
  conversationId: string,
): Promise<void> {
  // Paused HITL: the run task is over (worker released after auto-detach),
  // but the conversation is still parked on a pending question. Commit the
  // in-flight assistant message + tool results the same way the completed
  // path does, BUT preserve pendingAsk / pendingConfirmMap so the card
  // stays visible until the user answers or cancels. currentRunId stays
  // set too — the resume turn reuses the same run_id, so the SSE consumer
  // that re-attaches after the user submits will continue on this id.
  //
  // Keep `streamingConversationId === conversationId` while a pending
  // ask/confirm is still attached: MessageList gates `<AskUserCard>` on
  // that equality, and clearing it here would hide the card the user
  // needs to answer. Mirrors bootstrap's pending_hitl branch which
  // marks the conversation "streaming-attached" even with no live SSE.
  const state0 = get()
  // Superseded by another send — do not touch shared streamAgents / flags.
  if (!ownsStreamingConversation(state0, conversationId)) return

  const stillAttached =
    state0.pendingAsk !== null || Object.keys(state0.pendingConfirmMap).length > 0
  const nextStreamingConversationId = stillAttached ? conversationId : null

  const { assistantMessage, toolMessages } = buildTurnMessages(
    state0.streamAgents,
    state0.toolResultMap,
    state0.turnUsage[conversationId] ?? null,
    'stop',
    state0.currentRunId,
    null,
    committedToolCallIdsFor(state0.messages[conversationId]),
  )

  if (!assistantMessage) {
    set((state) => {
      if (!ownsStreamingConversation(state, conversationId)) {
        return {}
      }
      return {
        isStreaming: false,
        runLifecycle: { ...state.runLifecycle, [conversationId]: 'paused_hitl' },
        streamingConversationId: nextStreamingConversationId,
        statusPhase: null,
        streamConnection: null,
      }
    })
    return
  }

  set((state) => {
    if (!ownsStreamingConversation(state, conversationId)) {
      return { pendingSteers: { ...state.pendingSteers, [conversationId]: [] } }
    }
    return {
      messages: {
        ...state.messages,
        [conversationId]: [
          ...(state.messages[conversationId] ?? []),
          assistantMessage,
          ...toolMessages,
        ],
      },
      // Same rationale as finalizeCompletedStream — drop the in-flight
      // stream now that history owns the content.
      streamAgents: {},
      toolStartedMap: {},
      isStreaming: false,
      runLifecycle: { ...state.runLifecycle, [conversationId]: 'paused_hitl' },
      streamingConversationId: nextStreamingConversationId,
      statusPhase: null,
      streamConnection: null,
    }
  })
}

async function consumeRunStream(
  client: ApiClient,
  conversationId: string,
  runId: string,
  lastEventId: string | undefined,
  set: (partial: Partial<MessageStore> | ((state: MessageStore) => Partial<MessageStore>)) => void,
  get: () => MessageStore,
  signal?: AbortSignal,
  initialStreamError?: unknown,
): Promise<void> {
  const { batchedSet, flush } = createBatcher(
    set as (updater: (s: MessageStore) => Partial<MessageStore>) => void,
  )
  let shouldFinalize = true
  let sawDone = false
  let sawPausedDone = false
  let sawTerminalError = false
  let processed = 0
  let cursor = lastEventId
  let attempt = 0
  let pendingInitialError = initialStreamError

  const resetOwnedIdle = (): void => {
    set((s) =>
      ownsStreamingConversation(s, conversationId) && s.currentRunId === runId
        ? {
            isStreaming: false,
            streamingConversationId: null,
            currentRunId: null,
            pendingRunClientMessageId: null,
            statusPhase: null,
            streamConnection: null,
            runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
          }
        : {},
    )
  }

  try {
    while (!signal?.aborted) {
      if (get().currentRunId !== runId || get().cancellingConversationIds[conversationId]) {
        shouldFinalize = false
        return
      }
      let streamError: unknown = null
      if (pendingInitialError !== undefined) {
        streamError = pendingInitialError
        pendingInitialError = undefined
      } else {
        try {
          for await (const event of streamRun(
            client,
            conversationId,
            runId,
            cursor ?? undefined,
            signal,
            () => {
              if (get().currentRunId === runId) {
                set({ streamConnection: 'connected' })
              }
            },
          )) {
            const state = get()
            if (state.currentRunId !== runId) {
              shouldFinalize = false
              return
            }
            if (state.streamConnection !== 'connected') {
              set({ streamConnection: 'connected' })
            }
            if (event.event_id && state.lastAppliedEventId) {
              if (compareEventIds(event.event_id, state.lastAppliedEventId) <= 0) continue
            }
            attempt = 0

            if (event.type === 'artifact') {
              const artifactData = event.data as unknown as ArtifactEventData
              applyArtifactSseEvent(conversationId, artifactData.artifact)
            } else if (event.type === 'citation') {
              const citationData = event.data as unknown as import('../types').CitationData
              useCitationStore.getState().addCitation(conversationId, citationData)
            } else if (event.type === 'model_retry') {
              get().setRetryEvent(conversationId, event as RetryEvent)
              set((s) => ({
                lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
              }))
              continue
            } else if (event.type === 'model_failover') {
              // Append to the per-conversation banner list. Keep advancing the
              // applied-event cursor here so the next reattach doesn't replay it.
              get().clearRetryEvent(conversationId)
              const failoverEvent: FailoverEvent = {
                ...(event as FailoverEvent),
                run_id: (event as FailoverEvent).run_id ?? runId,
              }
              get().appendFailoverEvent(conversationId, failoverEvent)
              set((s) => ({
                lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
              }))
              continue
            } else if (event.type === 'error') {
              if (get().cancellingConversationIds[conversationId]) {
                continue
              }
              const errData = event.data as ErrorEventData
              flush()
              get().clearRetryEvent(conversationId)
              let didTerminal = false
              sawTerminalError = true
              set((s) => {
                const owns = ownsStreamingConversation(s, conversationId)
                if (owns) didTerminal = true
                return {
                  messages: {
                    ...s.messages,
                    [conversationId]: appendErroredAssistantTurn(s, conversationId, errData),
                  },
                  errors: {
                    ...s.errors,
                    [conversationId]: { runId: s.currentRunId ?? '', data: errData },
                  },
                  pendingSteers: {
                    ...s.pendingSteers,
                    [conversationId]: failedPendingSteers(s, conversationId),
                  },
                  ...(owns
                    ? {
                        streamAgents: {},
                        toolStartedMap: {},
                        toolResultMap: {},
                        isStreaming: false,
                        pendingConfirmMap: {},
                        pendingAsk: null,
                        streamingConversationId: null,
                        currentRunId: null,
                        pendingRunClientMessageId: null,
                        statusPhase: null,
                        streamConnection: null,
                        runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
                        lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
                      }
                    : {}),
                }
              })
              if (didTerminal) maybeMarkUnreadOnTerminal(get, conversationId)
              break
            } else if (event.type === 'done') {
              get().clearRetryEvent(conversationId)
              const usage = (event.data as Record<string, unknown>).usage as
                import('../types').UsageSummary | undefined
              const paused = (event.data as Record<string, unknown>).paused === true
              // Only advance the shared event cursor / usage while we still own
              // the stream — a superseded reattach must not clobber the live send.
              if (ownsStreamingConversation(get(), conversationId)) {
                const usageUpdate: Partial<MessageStore> = {
                  lastAppliedEventId: nextEventId(get().lastAppliedEventId, event.event_id),
                }
                if (usage) {
                  usageUpdate.turnUsage = {
                    ...get().turnUsage,
                    [conversationId]: usage.turn,
                  }
                  usageUpdate.sessionUsage = {
                    ...get().sessionUsage,
                    [conversationId]: usage.session,
                  }
                  usageUpdate.contextWindow = {
                    ...get().contextWindow,
                    [conversationId]: usage.context_window,
                  }
                  usageUpdate.contextTokens = {
                    ...get().contextTokens,
                    [conversationId]: usage.context_tokens ?? null,
                  }
                }
                set(usageUpdate)
                // paused: the run task is over but the conversation is parked
                // on a pending HITL question — keep pendingAsk / pendingConfirmMap
                // alive so the card stays visible until the user answers or cancels.
                if (paused) {
                  sawPausedDone = true
                } else {
                  sawDone = true
                }
              }
              break
            } else if (event.type === 'injected_message') {
              const d = event.data as InjectedMessageData
              // Flush batched stream mutations so the commit reads fully-applied
              // streamAgents, not a stale snapshot.
              flush()
              if (ownsStreamingConversation(get(), conversationId)) {
                set((s) => ({
                  lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
                }))
                get().__commitTurnAndInject(conversationId, d)
              }
              continue
            }

            if (!ownsStreamingConversation(get(), conversationId)) {
              shouldFinalize = false
              return
            }
            batchedSet((s) => applyStreamEvent(s, event))
            if (++processed % YIELD_EVERY === 0) {
              await yieldToEventLoop()
            }
          }
        } catch (err) {
          if ((err as Error).name === 'AbortError') {
            shouldFinalize = false
            return
          }
          streamError = err
        }
      }
      if (sawDone || sawPausedDone || sawTerminalError) break
      if (get().currentRunId !== runId || get().cancellingConversationIds[conversationId]) {
        shouldFinalize = false
        return
      }
      cursor = get().lastAppliedEventId ?? undefined
      if (streamError instanceof ApiError && streamError.status === 404) {
        if (
          signal?.aborted ||
          get().currentRunId !== runId ||
          !ownsStreamingConversation(get(), conversationId)
        ) {
          shouldFinalize = false
          return
        }
        try {
          await get().loadMessages(client, conversationId, {
            force: true,
            preserveOtherConversationStream: true,
            throwOnError: true,
            expectedRunId: runId,
          })
          shouldFinalize = false
          return
        } catch (reconcileErr) {
          if ((reconcileErr as Error).name === 'AbortError') {
            shouldFinalize = false
            return
          }
          if (
            reconcileErr instanceof ApiError &&
            (reconcileErr.status === 404 || reconcileErr.status === 403)
          ) {
            shouldFinalize = false
            resetOwnedIdle()
            return
          }
          streamError = reconcileErr
        }
      }
      attempt += 1
      if (streamError !== null || attempt > 1) {
        set({
          streamConnection: browserIsOnline() ? 'reconnecting' : 'disconnected',
        })
      }
      try {
        await waitForReconnect(
          attempt,
          signal,
          () =>
            get().currentRunId !== runId ||
            Boolean(get().cancellingConversationIds[conversationId]),
        )
      } catch {
        shouldFinalize = false
        return
      }
      try {
        const response = await getConversationBootstrap(client, conversationId)
        const { bootstrap } = response
        if (
          signal?.aborted ||
          get().currentRunId !== runId ||
          !ownsStreamingConversation(get(), conversationId)
        ) {
          shouldFinalize = false
          return
        }
        if (bootstrap && bootstrap.active_run?.run_id !== runId) {
          await get().loadMessages(client, conversationId, {
            force: true,
            preserveOtherConversationStream: true,
            throwOnError: true,
            expectedRunId: runId,
            prefetchedBootstrap: response,
          })
          shouldFinalize = false
          return
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          shouldFinalize = false
          return
        }
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          shouldFinalize = false
          resetOwnedIdle()
          return
        }
        set({
          streamConnection: browserIsOnline() ? 'reconnecting' : 'disconnected',
        })
      }
    }
  } finally {
    flush()
    if (shouldFinalize && get().currentRunId === runId) {
      if (sawPausedDone) {
        await finalizePausedStream(get, set, conversationId)
      } else if (sawDone) {
        await finalizeCompletedStream(get, set, conversationId)
      }
    }
    const after = get()
    const stillOwnsOrIdle =
      (after.currentRunId === null || after.currentRunId === runId) &&
      (after.streamingConversationId === null ||
        after.streamingConversationId === conversationId) &&
      after.pendingRunClientMessageId === null
    if (stillOwnsOrIdle && (sawDone || sawPausedDone || sawTerminalError || !after.isStreaming)) {
      set({ streamConnection: null })
    }
  }
}

/** Per-conversation mark timestamps for stale-clear protection (module-local). */
const unreadMarkAt: Record<string, number> = {}

export const useMessageStore = create<MessageStore>((set, get) => ({
  messages: {},
  loadingMessagesByConv: {},
  bootstrapEtags: {},
  pendingSteers: {},
  backgroundTasks: {},
  backgroundEvents: {},
  backgroundEventCursor: {},
  backgroundEventsHasMore: {},
  backgroundSummary: {},
  executionGeneration: {},
  stopAllStatus: {},
  runControl: {},
  refreshingBackground: {},
  backgroundRefreshError: {},
  runLifecycle: {},
  streamAgents: {},
  isStreaming: false,
  streamingConversationId: null,
  currentRunId: null,
  pendingRunClientMessageId: null,
  streamConnection: null,
  lastAnsweredAskQuestionId: null,
  lastResolvedSandboxQuestionId: null,
  lastAppliedEventId: null,
  statusPhase: null,
  errors: {},
  lastRunStatus: null,
  todosByConversation: {},
  todoLiveNonceByConversation: {},
  toolStartedMap: {},
  toolResultMap: {},
  pendingConfirmMap: {},
  pendingAsk: null,
  cancellingConversationIds: {},
  failoverEvents: {},
  retryEvents: {},
  turnUsage: {},
  sessionUsage: {},
  contextWindow: {},
  contextTokens: {},
  oldestSeqByConv: {},
  hasMoreByConv: {},
  loadingOlderByConv: {},
  // Hydrated from localStorage below when running in a browser.
  unreadConversationIds: {},

  appendFailoverEvent(conversationId, event) {
    const withRunId = event.run_id ? event : { ...event, run_id: get().currentRunId }
    set((s) => ({
      failoverEvents: {
        ...s.failoverEvents,
        [conversationId]: [...(s.failoverEvents[conversationId] ?? []), withRunId],
      },
    }))
  },

  setRetryEvent(conversationId, event) {
    set((s) => ({
      retryEvents: { ...s.retryEvents, [conversationId]: event },
    }))
  },

  clearRetryEvent(conversationId) {
    set((s) => ({
      retryEvents: { ...s.retryEvents, [conversationId]: null },
    }))
  },

  appendHistoryMessage(conversationId, message) {
    const [normalized] = normalizeMessages([message], conversationId)
    if (!normalized) return
    set((s) => {
      const existing = s.messages[conversationId] ?? []
      if (normalized.id && existing.some((m) => m.id === normalized.id)) {
        return s
      }
      // Dedup compaction markers that share the same seq (reload + optimistic).
      if (normalized.seq != null && existing.some((m) => m.seq === normalized.seq)) {
        return s
      }
      return {
        messages: {
          ...s.messages,
          [conversationId]: [...existing, normalized],
        },
      }
    })
  },

  async refreshBackground(client, conversationId) {
    if (get().refreshingBackground[conversationId]) return
    const startingSummary = get().backgroundSummary[conversationId]
    set((state) => ({
      refreshingBackground: {
        ...state.refreshingBackground,
        [conversationId]: true,
      },
    }))
    try {
      const [inflight, eventPage] = await Promise.all([
        listBackgroundTasks(client, conversationId),
        listBackgroundTaskEvents(client, conversationId, { delivery: 'all' }),
      ])
      const cachedEvents = get().backgroundEvents[conversationId] ?? []
      const newestEventIds = new Set(eventPage.items.map((event) => event.id))
      const unresolvedEventIds = new Set(
        cachedEvents
          .filter(
            (event) =>
              (event.state === 'pending' || event.state === 'claimed') &&
              !newestEventIds.has(event.id),
          )
          .map((event) => event.id),
      )
      const refreshedOlderEvents: BackgroundTaskEvent[] = []
      const visitedCursors = new Set<string>()
      let refreshCursor = eventPage.next_cursor
      let remainingPages = Math.ceil(cachedEvents.length / 50) + 1
      while (
        unresolvedEventIds.size > 0 &&
        refreshCursor !== null &&
        !visitedCursors.has(refreshCursor) &&
        remainingPages > 0
      ) {
        visitedCursors.add(refreshCursor)
        const olderPage = await listBackgroundTaskEvents(client, conversationId, {
          delivery: 'all',
          cursor: refreshCursor,
          limit: 50,
        })
        refreshedOlderEvents.push(...olderPage.items)
        for (const event of olderPage.items) unresolvedEventIds.delete(event.id)
        refreshCursor = olderPage.has_more ? olderPage.next_cursor : null
        remainingPages -= 1
      }
      const refreshedEvents = [...eventPage.items, ...refreshedOlderEvents]
      const knownIds = new Set<string>()
      for (const task of inflight) knownIds.add(task.id)
      for (const event of refreshedEvents) knownIds.add(event.task_id)
      for (const task of get().backgroundTasks[conversationId] ?? []) knownIds.add(task.id)
      const boundedIds = [...knownIds].slice(0, 100)
      const tasks =
        boundedIds.length > 0
          ? await listBackgroundTasks(client, conversationId, boundedIds)
          : inflight
      const actionableIds = new Set(inflight.map((task) => task.id))
      const byId = new Map(tasks.map((task) => [task.id, task]))
      for (const task of inflight) {
        const current = byId.get(task.id)
        if (!current || task.revision > current.revision) byId.set(task.id, task)
      }
      const mergedTasks = [...byId.values()].sort(
        (left, right) =>
          left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id),
      )
      const derivedSummary: BackgroundTaskSummary = {
        // The unfiltered task query is the authoritative actionable set: it
        // includes every in-flight task, pending notification, and cleanup
        // row even when that task's event is older than the first event page.
        // Fresh event/detail reads also cover work created between the two
        // concurrent snapshot requests.
        has_inflight: mergedTasks.some((task) =>
          ['starting', 'running', 'waiting_input', 'unknown'].includes(task.state),
        ),
        has_pending:
          inflight.some((task) => task.notification.has_pending) ||
          refreshedEvents.some((event) => event.state === 'pending' || event.state === 'claimed'),
        has_cleanup: mergedTasks.some((task) => task.cleanup_pending),
        can_stop: mergedTasks.some((task) => task.capabilities.can_stop),
      }
      set((state) => ({
        backgroundTasks: {
          ...state.backgroundTasks,
          [conversationId]: [
            ...new Map(
              [
                ...mergedTasks,
                ...(state.backgroundTasks[conversationId] ?? []).filter(
                  (task) =>
                    !(
                      ['starting', 'running', 'waiting_input', 'unknown'].includes(task.state) ||
                      task.cleanup_pending ||
                      task.notification.has_pending ||
                      task.capabilities.can_stop
                    ) || actionableIds.has(task.id),
                ),
              ]
                .sort((left, right) => left.revision - right.revision)
                .map((task) => [task.id, task]),
            ).values(),
          ].sort(
            (left, right) =>
              left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id),
          ),
        },
        ...(() => {
          const merged = mergeBackgroundEventPage(
            state.backgroundEvents[conversationId] ?? [],
            state.backgroundEventCursor[conversationId],
            state.backgroundEventsHasMore[conversationId],
            eventPage,
          )
          const items = [
            ...new Map(
              [...merged.items, ...refreshedOlderEvents]
                .sort((left, right) => left.revision - right.revision)
                .map((event) => [event.id, event]),
            ).values(),
          ]
          return {
            backgroundEvents: {
              ...state.backgroundEvents,
              [conversationId]: items,
            },
            backgroundEventCursor: {
              ...state.backgroundEventCursor,
              [conversationId]: merged.cursor,
            },
            backgroundEventsHasMore: {
              ...state.backgroundEventsHasMore,
              [conversationId]: merged.hasMore,
            },
          }
        })(),
        backgroundSummary: {
          ...state.backgroundSummary,
          [conversationId]:
            state.backgroundSummary[conversationId] !== startingSummary
              ? {
                  has_inflight:
                    derivedSummary.has_inflight ||
                    Boolean(state.backgroundSummary[conversationId]?.has_inflight),
                  has_pending:
                    derivedSummary.has_pending ||
                    Boolean(state.backgroundSummary[conversationId]?.has_pending),
                  has_cleanup:
                    derivedSummary.has_cleanup ||
                    Boolean(state.backgroundSummary[conversationId]?.has_cleanup),
                  can_stop:
                    derivedSummary.can_stop ||
                    Boolean(state.backgroundSummary[conversationId]?.can_stop),
                }
              : {
                  has_inflight: derivedSummary.has_inflight,
                  has_pending: derivedSummary.has_pending,
                  has_cleanup: derivedSummary.has_cleanup,
                  can_stop: derivedSummary.can_stop,
                },
        },
        refreshingBackground: withoutConversationFlag(state.refreshingBackground, conversationId),
        backgroundRefreshError: {
          ...state.backgroundRefreshError,
          [conversationId]: null,
        },
      }))
    } catch (error) {
      set((state) => ({
        refreshingBackground: withoutConversationFlag(state.refreshingBackground, conversationId),
        backgroundRefreshError: {
          ...state.backgroundRefreshError,
          [conversationId]: error instanceof Error ? error.message : String(error),
        },
      }))
      throw error
    }
  },

  async loadMoreBackgroundEvents(client, conversationId) {
    const cursor = get().backgroundEventCursor[conversationId]
    if (!cursor || !get().backgroundEventsHasMore[conversationId]) return
    const page = await listBackgroundTaskEvents(client, conversationId, {
      delivery: 'all',
      cursor,
    })
    const taskIds = [...new Set(page.items.map((event) => event.task_id))].slice(0, 100)
    const tasks =
      taskIds.length > 0 ? await listBackgroundTasks(client, conversationId, taskIds) : []
    set((state) => {
      const events = new Map(
        [...(state.backgroundEvents[conversationId] ?? []), ...page.items]
          .sort((left, right) => left.revision - right.revision)
          .map((event) => [event.id, event]),
      )
      const taskMap = new Map(
        [...(state.backgroundTasks[conversationId] ?? []), ...tasks]
          .sort((left, right) => left.revision - right.revision)
          .map((task) => [task.id, task]),
      )
      const cursorStillCurrent = state.backgroundEventCursor[conversationId] === cursor
      return {
        backgroundEvents: {
          ...state.backgroundEvents,
          [conversationId]: [...events.values()],
        },
        backgroundEventCursor: {
          ...state.backgroundEventCursor,
          [conversationId]: cursorStillCurrent
            ? page.next_cursor
            : state.backgroundEventCursor[conversationId],
        },
        backgroundEventsHasMore: {
          ...state.backgroundEventsHasMore,
          [conversationId]: cursorStillCurrent
            ? page.has_more
            : state.backgroundEventsHasMore[conversationId],
        },
        backgroundTasks: {
          ...state.backgroundTasks,
          [conversationId]: [...taskMap.values()],
        },
      }
    })
  },

  async stopTask(client, conversationId, taskId) {
    const result = await requestBackgroundTaskStop(client, conversationId, taskId)
    set((state) => {
      const current = state.backgroundTasks[conversationId] ?? []
      const next = current.some((task) => task.id === result.task.id)
        ? current.map((task) =>
            task.id === result.task.id && result.task.revision >= task.revision
              ? result.task
              : task,
          )
        : [...current, result.task]
      return {
        backgroundTasks: { ...state.backgroundTasks, [conversationId]: next },
      }
    })
  },

  async stopAllWork(client, conversationId) {
    // A new admission reopens a closed conversation by advancing its generation.
    // Re-read the authoritative value at click time so a long-open tab never
    // submits a harmless-but-misleading Stop-all against an older generation.
    const generation = await getConversationExecutionGeneration(client, conversationId)
    const result = await stopAllConversationWork(client, conversationId, generation)
    set((state) => ({
      executionGeneration: {
        ...state.executionGeneration,
        [conversationId]: generation,
      },
      stopAllStatus: {
        ...state.stopAllStatus,
        [conversationId]: {
          execution_generation: result.execution_generation,
          requested_at: new Date().toISOString(),
          cleanup_pending: result.cleanup_pending,
        },
      },
    }))
  },

  async loadMessages(
    client: ApiClient,
    conversationId: string,
    options?: {
      force?: boolean
      conditional?: boolean
      throwOnError?: boolean
      preserveLoadedHistory?: boolean
      preserveOtherConversationStream?: boolean
      expectedRunId?: string
      prefetchedBootstrap?: Awaited<ReturnType<typeof getConversationBootstrap>>
    },
  ) {
    const force = options?.force === true
    const conditional = options?.conditional === true && !force
    const restricted = Boolean(
      options?.preserveOtherConversationStream ||
      options?.expectedRunId !== undefined ||
      options?.throwOnError,
    )
    const state = get()
    if (!force && state.isStreaming && state.streamingConversationId === conversationId) return
    const shouldSkipForConcurrentStream = (s: MessageStore): boolean => {
      if (
        options?.preserveOtherConversationStream &&
        s.streamingConversationId !== null &&
        s.streamingConversationId !== conversationId
      ) {
        return true
      }
      if (options?.expectedRunId !== undefined && s.currentRunId !== options.expectedRunId) {
        return true
      }
      return false
    }
    if (shouldSkipForConcurrentStream(state)) return
    const requestKey = JSON.stringify([
      useAuthStore.getState().user?.id,
      client.baseUrl,
      client.workspaceId,
      conversationId,
    ])
    // The page-level effect and <MessageList>'s own effect both fire on mount
    // — dedupe so the (heavy) bootstrap fetch runs once per conversation open.
    let existingLoad = loadMessagesInFlight.get(requestKey)
    while (existingLoad) {
      if (!force && !existingLoad.restricted && (conditional || !existingLoad.conditional)) {
        return existingLoad.promise
      }
      // Recovery still needs a full response if the background check failed.
      await existingLoad.promise.catch(() => undefined)
      existingLoad = loadMessagesInFlight.get(requestKey)
    }
    const showLoading = !conditional || get().messages[conversationId] === undefined
    if (showLoading) {
      set((s) => ({
        loadingMessagesByConv: { ...s.loadingMessagesByConv, [conversationId]: true },
      }))
    }
    const promise = (async () => {
      try {
        const etag =
          conditional && get().messages[conversationId] !== undefined
            ? (get().bootstrapEtags[requestKey] ?? undefined)
            : undefined
        const response =
          options?.prefetchedBootstrap ??
          (await getConversationBootstrap(client, conversationId, etag))
        const { bootstrap } = response
        if (bootstrap === null) return
        const current = get()
        if (shouldSkipForConcurrentStream(current)) return
        if (!force && current.isStreaming && current.streamingConversationId === conversationId)
          return

        let messages = normalizeMessages(bootstrap.messages ?? [], conversationId)
        if (bootstrap.active_run?.user_message) {
          messages = trimHistoryForActiveRun(
            messages,
            bootstrap.active_run.run_id,
            bootstrap.active_run.user_message,
            bootstrap.active_run.started_at ?? null,
          )
        }
        const preserveHistory = options?.preserveLoadedHistory === true
        if (preserveHistory) {
          messages = await fillHistoryGap(
            client,
            conversationId,
            current.messages[conversationId] ?? [],
            messages,
          )
          const refreshed = get()
          if (shouldSkipForConcurrentStream(refreshed)) return
          if (
            !force &&
            refreshed.isStreaming &&
            refreshed.streamingConversationId === conversationId
          ) {
            return
          }
        }

        // Backend walks the full history (not just the tail) to pick the
        // latest ``write_todos`` state — see ``find_latest_todos`` in
        // services/history_window.py. ``null`` means no todos were ever
        // written for this thread.
        const restoredTodos = bootstrap.todos ?? []
        hydrateCitationsFromHistory(conversationId, messages)
        const usageSummary = bootstrap.usage_summary
        const newTurnUsage = {
          ...get().turnUsage,
          [conversationId]: reuseEqualValue(
            get().turnUsage[conversationId] ?? null,
            (usageSummary?.turn ?? null) as import('../types').TurnUsage | null,
          ),
        }
        const newSessionUsage = {
          ...get().sessionUsage,
          [conversationId]: reuseEqualValue(
            get().sessionUsage[conversationId] ?? null,
            (usageSummary?.session ?? null) as import('../types').SessionUsage | null,
          ),
        }
        const newContextWindow = {
          ...get().contextWindow,
          [conversationId]: usageSummary?.context_window ?? null,
        }
        const newContextTokens = {
          ...get().contextTokens,
          [conversationId]: usageSummary?.context_tokens ?? null,
        }
        // Cold-start fallback: when the Redis event log has aged out, the
        // backend returns the unresolved HITL request inline. Seed the same
        // pendingAsk / pendingConfirmMap slots the live SSE path populates so
        // the card re-renders on refresh without replaying events.
        //
        // Post-answer race: when the user just submitted an answer, the
        // optimistic clear set pendingAsk = null, but the bootstrap that
        // follows can race the backend's `save_pending_request(None)` —
        // the DB pending row is still there, so this code would re-seed
        // the form for the same run_id and the user would see a momentary
        // re-flash of the question they already answered. Skip the seed
        // when the store is already tracking this exact run; the SSE
        // reattach (which starts strictly after the paused-done event)
        // will land the ask_user_resolved any moment now anyway.
        const pending = bootstrap.pending_hitl ?? null
        const currentState = get()
        const hasPendingLocalCancel =
          Boolean(currentState.cancellingConversationIds[conversationId]) &&
          currentState.streamingConversationId === conversationId &&
          currentState.pendingRunClientMessageId !== null &&
          currentState.currentRunId === null
        const nextCancelling = bootstrap.run_control?.cleanup_pending
          ? true
          : hasPendingLocalCancel
            ? true
            : !bootstrap.active_run && !bootstrap.pending_hitl
              ? false
              : Boolean(currentState.cancellingConversationIds[conversationId])
        // If the user just answered this exact question, the backend's
        // `save_pending_request(None)` may not have committed yet when
        // bootstrap fetched — DB pending_hitl is stale. Skip the re-seed
        // so the form doesn't flash back. SSE delivers
        // `ask_user_resolved` shortly after either way.
        const alreadyAnsweredThisQuestion =
          pending !== null && pending.question_id === currentState.lastAnsweredAskQuestionId
        const alreadyResolvedThisConfirm =
          pending !== null &&
          pending.kind === 'sandbox_confirm' &&
          pending.question_id === currentState.lastResolvedSandboxQuestionId
        const skipSeed =
          !nextCancelling && (alreadyAnsweredThisQuestion || alreadyResolvedThisConfirm)
        let seedPendingAsk: PendingAsk | null = null
        let seedPendingConfirmMap: Record<string, PendingConfirm> = {}
        if (!nextCancelling && pending && pending.kind === 'ask_user' && !skipSeed) {
          const requestedAt = Date.parse(pending.requested_at)
          seedPendingAsk = {
            question_id: pending.question_id,
            questions: pending.questions,
            timeout_seconds: null,
            requestedAt: Number.isNaN(requestedAt) ? Date.now() : requestedAt,
            run_id: pending.run_id,
            ...(pending.actor_user_id != null ? { actor_user_id: pending.actor_user_id } : {}),
            ...(pending.actor_display_name != null
              ? { actor_display_name: pending.actor_display_name }
              : {}),
          }
        } else if (!nextCancelling && pending && pending.kind === 'sandbox_confirm' && !skipSeed) {
          const requestedAt = Date.parse(pending.requested_at)
          seedPendingConfirmMap = {
            [pending.tool_call_id]: {
              question_id: pending.question_id,
              command: pending.command,
              matched_pattern: pending.matched_pattern,
              timeout_seconds: null,
              requestedAt: Number.isNaN(requestedAt) ? Date.now() : requestedAt,
              run_id: pending.run_id,
              ...(pending.actor_user_id != null ? { actor_user_id: pending.actor_user_id } : {}),
              ...(pending.actor_display_name != null
                ? { actor_display_name: pending.actor_display_name }
                : {}),
            },
          }
        }

        // pending_hitl fallback: when the Redis active-run key has aged out
        // during a long pause, bootstrap.active_run is null but the DB
        // pending + run_id ARE still recoverable (via pending_hitl). Treat
        // the pending_hitl payload as "this conversation is paused on
        // run_id and the card must render"; only tail the SSE run stream
        // when Redis still holds `active_run` (otherwise /runs/{id}/stream 404s).
        //
        // MessageList gates AskUserCard on `streamingConversationId ===
        // conversationId`; without this, an ask_user paused beyond Redis
        // TTL has its pendingAsk seeded but the card stays hidden.
        const pendingHitlRunId = bootstrap.pending_hitl?.run_id ?? null
        const hasPendingHitl = pendingHitlRunId !== null
        const streamRunId = nextCancelling
          ? null
          : (bootstrap.active_run?.run_id ?? pendingHitlRunId)
        const streamingActive = !nextCancelling && (!!bootstrap.active_run || hasPendingHitl)
        // Paused HITL: SSE is attached when Redis active_run exists, but the worker
        // has detached. Don't light up "is streaming" indicators (typing dots etc.);
        // the <AskUserCard> and composer hint already convey state. `pendingAsk`
        // and `pendingConfirmMap` are the truth signals here. We keep
        // `streamingConversationId` set so MessageList's `pendingAsk &&
        // streamingConversationId === conversationId` gate still fires.
        const isResumingHitl =
          (hasPendingHitl && bootstrap.active_run?.status === 'running') ||
          (skipSeed && Boolean(bootstrap.active_run))
        const isPaused =
          !isResumingHitl && (bootstrap.active_run?.status === 'paused_hitl' || hasPendingHitl)
        const isStreamingActive = streamingActive && !isPaused
        const nextStreamAgents: Record<string, AgentStream> = isStreamingActive
          ? { [MAIN_AGENT_KEY]: emptyStream() }
          : {}
        const tailRunId = !nextCancelling ? (bootstrap.active_run?.run_id ?? null) : null
        const lifecycle: RunLifecycle = nextCancelling
          ? 'stopping'
          : isResumingHitl
            ? 'resuming_hitl'
            : hasPendingHitl
              ? 'paused_hitl'
              : bootstrap.active_run
                ? 'running'
                : 'idle'
        // `bootstrap.messages` already includes everything up to the latest
        // event in the Redis stream at fetch time. The SSE reattach should
        // pick up STRICTLY-NEW events from here; without this cursor the
        // post-answer reattach replays the paused turn (doubling the
        // assistant message into streamAgents) and hits the paused `done`
        // event mid-replay, breaking out of consumeRunStream before any
        // resume-turn events can be read. Seed both the XREAD cursor and
        // the in-store dedupe guard from `active_run.last_event_id`.
        const streamCursor = bootstrap.active_run?.last_event_id ?? null

        // Hydrate per-conversation error from bootstrap if the last run ended
        // with a classified error (e.g. context_length_exceeded). This lets the
        // bubble reappear on page reload without waiting for an SSE event.
        //
        // Priority: active_run.error_code > last_run_error > leave existing state.
        // The active-run pointer is cleared when the run reaches a terminal status,
        // so after a failed run completes the active slot is gone but last_run_error
        // persists independently (separate Redis key, same TTL).
        let seedError: { runId: string; data: ErrorEventData } | null | undefined
        if (bootstrap.active_run?.error_code) {
          seedError = {
            runId: bootstrap.active_run.run_id,
            data: {
              error_code: bootstrap.active_run.error_code,
              params: bootstrap.active_run.error_params ?? undefined,
              message: bootstrap.active_run.error_message ?? bootstrap.active_run.error_code,
            },
          }
        } else if (bootstrap.last_run_error) {
          seedError = {
            runId: bootstrap.last_run_error.run_id,
            data: {
              error_code: bootstrap.last_run_error.error_code,
              params: (bootstrap.last_run_error.error_params ?? undefined) as
                Record<string, unknown> | undefined,
              message: bootstrap.last_run_error.error_message,
            },
          }
        }
        const hasPersistedAssistant = messages.some((msg) => msg.role === 'assistant')
        const currentError = get().errors[conversationId]
        const nextError =
          seedError ?? (!hasPersistedAssistant && currentError !== null ? currentError : null)

        const injectedHistorySteerIds = new Set(
          messages.flatMap((message) => {
            const steerId = message.role === 'user' ? message.metadata?.steer_id : undefined
            return typeof steerId === 'string' ? [steerId] : []
          }),
        )
        const serverPendingSteers: PendingSteer[] = (bootstrap.pending_steers ?? [])
          .filter((row) => !injectedHistorySteerIds.has(row.steer_id))
          .map((row) => ({
            steerId: row.steer_id,
            text: row.content,
            state: row.state,
            createdAt: row.created_at,
          }))

        let didApplyBootstrapState = false
        let preservedPendingAdmission = false
        set((s) => {
          if (shouldSkipForConcurrentStream(s)) return {}
          didApplyBootstrapState = true
          const awaitingPendingCancelRunId =
            Boolean(s.cancellingConversationIds[conversationId]) &&
            s.streamingConversationId === conversationId &&
            s.pendingRunClientMessageId !== null &&
            s.currentRunId === null
          preservedPendingAdmission = awaitingPendingCancelRunId
          const serverSteerIds = new Set(serverPendingSteers.map((pending) => pending.steerId))
          const unmatchedSubmitting = (s.pendingSteers[conversationId] ?? []).filter(
            (pending) =>
              pending.state === 'submitting' &&
              !serverSteerIds.has(pending.steerId) &&
              !injectedHistorySteerIds.has(pending.steerId),
          )
          const hydratedPending = [...serverPendingSteers, ...unmatchedSubmitting].sort(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) ||
              left.steerId.localeCompare(right.steerId),
          )
          const backgroundPage = bootstrap.background_events ?? {
            items: [],
            next_cursor: null,
            has_more: false,
          }
          const mergedBackgroundEvents = mergeBackgroundEventPage(
            s.backgroundEvents[conversationId] ?? [],
            s.backgroundEventCursor[conversationId],
            s.backgroundEventsHasMore[conversationId],
            backgroundPage,
          )
          const currentMessages = s.messages[conversationId] ?? []
          const nextMessages = reuseHistoryMessages(
            currentMessages,
            preserveHistory ? mergeHistoryTail(currentMessages, messages) : messages,
          )
          const hasExistingCursor = Object.prototype.hasOwnProperty.call(
            s.oldestSeqByConv,
            conversationId,
          )
          const hasExistingMore = Object.prototype.hasOwnProperty.call(
            s.hasMoreByConv,
            conversationId,
          )
          return {
            bootstrapEtags: { ...s.bootstrapEtags, [requestKey]: response.etag },
            messages: {
              ...s.messages,
              [conversationId]:
                awaitingPendingCancelRunId && !bootstrap.active_run
                  ? currentMessages
                  : nextMessages,
            },
            oldestSeqByConv: {
              ...s.oldestSeqByConv,
              [conversationId]:
                preserveHistory && hasExistingCursor
                  ? s.oldestSeqByConv[conversationId]
                  : bootstrap.oldest_seq,
            },
            hasMoreByConv: {
              ...s.hasMoreByConv,
              [conversationId]:
                preserveHistory && hasExistingMore
                  ? s.hasMoreByConv[conversationId]
                  : bootstrap.has_more,
            },
            todosByConversation: {
              ...s.todosByConversation,
              [conversationId]: reuseEqualValue(
                s.todosByConversation[conversationId] ?? [],
                restoredTodos,
              ),
            },
            // Clear only when bootstrap has authoritative error state or persisted
            // assistant history; otherwise keep a live error visible through the
            // bootstrap race.
            errors: { ...s.errors, [conversationId]: nextError },
            lastRunStatus: bootstrap.last_run_status ?? null,
            streamAgents: awaitingPendingCancelRunId
              ? s.streamAgents
              : reuseEqualValue(s.streamAgents, nextStreamAgents),
            pendingSteers: {
              ...s.pendingSteers,
              [conversationId]: reuseEqualValue(
                s.pendingSteers[conversationId] ?? [],
                hydratedPending,
              ),
            },
            backgroundTasks: {
              ...s.backgroundTasks,
              [conversationId]: s.backgroundTasks[conversationId] ?? [],
            },
            backgroundEvents: {
              ...s.backgroundEvents,
              [conversationId]: reuseEqualValue(
                s.backgroundEvents[conversationId] ?? [],
                mergedBackgroundEvents.items,
              ),
            },
            backgroundEventCursor: {
              ...s.backgroundEventCursor,
              [conversationId]: mergedBackgroundEvents.cursor,
            },
            backgroundEventsHasMore: {
              ...s.backgroundEventsHasMore,
              [conversationId]: mergedBackgroundEvents.hasMore,
            },
            backgroundSummary: {
              ...s.backgroundSummary,
              [conversationId]: bootstrap.background_summary ?? {
                has_inflight: false,
                has_pending: false,
                has_cleanup: false,
                can_stop: false,
              },
            },
            executionGeneration: {
              ...s.executionGeneration,
              [conversationId]: bootstrap.execution_generation ?? 0,
            },
            stopAllStatus: {
              ...s.stopAllStatus,
              [conversationId]: bootstrap.stop_all ?? null,
            },
            runControl: {
              ...s.runControl,
              [conversationId]: bootstrap.run_control ?? null,
            },
            runLifecycle: { ...s.runLifecycle, [conversationId]: lifecycle },
            toolStartedMap: {},
            // A periodic baseline refresh returns only the newest page. Build
            // this map from the merged history so older loaded tool cards keep
            // their result state and previews.
            toolResultMap: reuseEqualValue(s.toolResultMap, toolResultsFromHistory(nextMessages)),
            // When `skipSeed` fired (we just answered this exact question),
            // preserve the current pendingAsk / pendingConfirmMap
            // instead of clearing them. The form stays mounted in its
            // submitting/cancelling state until the SSE `ask_user_resolved`
            // event arrives, which avoids the visible blank gap that
            // optimistic-clear used to produce.
            pendingConfirmMap: skipSeed
              ? s.pendingConfirmMap
              : reuseEqualValue(s.pendingConfirmMap, seedPendingConfirmMap),
            pendingAsk: skipSeed ? s.pendingAsk : reuseEqualValue(s.pendingAsk, seedPendingAsk),
            cancellingConversationIds:
              nextCancelling || awaitingPendingCancelRunId
                ? { ...s.cancellingConversationIds, [conversationId]: true }
                : withoutConversationFlag(s.cancellingConversationIds, conversationId),
            isStreaming: awaitingPendingCancelRunId ? s.isStreaming : isStreamingActive,
            streamingConversationId: awaitingPendingCancelRunId
              ? s.streamingConversationId
              : streamingActive
                ? conversationId
                : null,
            currentRunId: awaitingPendingCancelRunId
              ? (bootstrap.active_run?.run_id ?? s.currentRunId)
              : streamRunId,
            streamConnection: isStreamingActive ? 'connected' : null,
            pendingRunClientMessageId: awaitingPendingCancelRunId
              ? s.pendingRunClientMessageId
              : null,
            lastAppliedEventId: streamCursor,
            statusPhase: null,
            turnUsage: newTurnUsage,
            sessionUsage: newSessionUsage,
            contextWindow: newContextWindow,
            contextTokens: newContextTokens,
          }
        })

        if (!didApplyBootstrapState) return

        if (tailRunId !== null) {
          activeStreamController?.abort()
          const controller = new AbortController()
          activeStreamController = controller
          const runId = tailRunId
          const lastEventId = streamCursor ?? undefined
          queueMicrotask(() => {
            void consumeRunStream(
              client,
              conversationId,
              runId,
              lastEventId,
              set,
              get,
              controller.signal,
            ).finally(() => {
              if (activeStreamController === controller) {
                activeStreamController = null
              }
            })
          })
        } else if (!preservedPendingAdmission) {
          activeStreamController?.abort()
          activeStreamController = null
        }
      } catch (err) {
        if (options?.throwOnError) throw err
        // 404/403 just mean the conversation was deleted or the user lost
        // access — the page-level effect renders ErrorState for those, so we
        // don't want to *also* seed an internal_error bubble that flashes on
        // the next navigation. Surface anything else (network, 5xx, …) as
        // before so the user sees the failure.
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) return
        set((s) => ({
          errors: {
            ...s.errors,
            [conversationId]: {
              runId: s.currentRunId ?? '',
              data: { error_code: 'internal_error', message: (err as Error).message },
            },
          },
        }))
      }
    })()
    loadMessagesInFlight.set(requestKey, { promise, conditional, restricted })
    try {
      await promise
    } finally {
      if (loadMessagesInFlight.get(requestKey)?.promise === promise) {
        loadMessagesInFlight.delete(requestKey)
      }
      if (showLoading) {
        set((s) => ({
          loadingMessagesByConv: { ...s.loadingMessagesByConv, [conversationId]: false },
        }))
      }
    }
  },

  async loadOlderMessages(client: ApiClient, conversationId: string) {
    const state = get()
    if (!state.hasMoreByConv[conversationId]) return
    const cursor = state.oldestSeqByConv[conversationId]
    if (cursor == null) return
    // Click-spam + deep-link loop share one fetch — see ``loadOlderInFlight``.
    const existing = loadOlderInFlight.get(conversationId)
    if (existing) return existing

    set((s) => ({
      loadingOlderByConv: { ...s.loadingOlderByConv, [conversationId]: true },
    }))
    const promise = (async () => {
      try {
        const page = await getHistoryWindow(client, conversationId, { beforeSeq: cursor })
        const older = normalizeMessages(page.messages, conversationId)
        hydrateCitationsFromHistory(conversationId, older)
        set((s) => ({
          messages: {
            ...s.messages,
            [conversationId]: [...older, ...(s.messages[conversationId] ?? [])],
          },
          oldestSeqByConv: {
            ...s.oldestSeqByConv,
            [conversationId]: page.oldest_seq ?? s.oldestSeqByConv[conversationId],
          },
          hasMoreByConv: { ...s.hasMoreByConv, [conversationId]: page.has_more },
        }))
      } catch (err) {
        // Surface the failure through the same per-conversation errors slice
        // ``loadMessages`` uses, so a failed backscroll renders the existing
        // RunErrorBubble instead of silently re-enabling the button.
        set((s) => ({
          errors: {
            ...s.errors,
            [conversationId]: {
              runId: s.currentRunId ?? '',
              data: { error_code: 'internal_error', message: (err as Error).message },
            },
          },
        }))
      } finally {
        set((s) => ({
          loadingOlderByConv: { ...s.loadingOlderByConv, [conversationId]: false },
        }))
      }
    })()
    loadOlderInFlight.set(conversationId, promise)
    try {
      await promise
    } finally {
      loadOlderInFlight.delete(conversationId)
    }
  },

  async loadOlderUntilSeq(
    client: ApiClient,
    conversationId: string,
    targetSeq: number,
    signal?: AbortSignal,
  ) {
    // Bounded by the dataset (each iteration either advances ``oldestSeq``
    // toward ``targetSeq`` or trips ``hasMore=false``); ``loadOlderMessages``
    // self-dedups so concurrent triggers don't double-fire.
    while (true) {
      if (signal?.aborted) return
      const s = get()
      const oldest = s.oldestSeqByConv[conversationId]
      if (oldest != null && oldest <= targetSeq) return
      if (!s.hasMoreByConv[conversationId]) return
      await get().loadOlderMessages(client, conversationId)
      // Stall guard: only ``oldestSeq`` retreating signals a real prepend.
      // A length / dedup-skip / fetch-failure leaves ``oldestSeq`` pinned,
      // so we abandon instead of looping forever — but a concurrent click
      // on "Load earlier" that also moves the cursor counts as progress.
      const next = get().oldestSeqByConv[conversationId]
      if (next == null || next === oldest) return
    }
  },

  async send(
    client: ApiClient,
    conversationId: string,
    content: string,
    attachmentIds?: string[],
    attachments?: import('../types').MessageAttachment[],
    options?: { model_key?: string | null; reasoning?: ReasoningControl | null },
  ) {
    if (get().cancellingConversationIds[conversationId]) {
      throw new ApiError('Previous turn is still finishing.', 409, 'active_run_conflict', null)
    }
    const isFirstTurn = (get().messages[conversationId] ?? []).length === 0
    if (isFirstTurn && content.trim()) {
      void useConversationStore.getState().generateTitle(client, conversationId, content)
    }

    // Stamp the local sender's identity onto every optimistic bubble (1:1
    // included) so a later 1:1→group conversion can attribute the message and
    // the badge shows live in group chats. The UI gates display on is_group_chat.
    const me = useAuthStore.getState().user
    const senderMeta =
      me != null ? { sender_user_id: me.id, sender_display_name: me.display_name ?? me.email } : {}

    const userMessageId = nextMessageId('user-temp')
    const userMessage: UserMessageType = {
      id: userMessageId,
      role: 'user',
      content: [{ type: 'text', text: content }],
      timestamp: Date.now() / 1000,
      metadata: {
        client_message_id: userMessageId,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...senderMeta,
      },
    }

    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: [...(state.messages[conversationId] ?? []), userMessage],
      },
      streamAgents: { [MAIN_AGENT_KEY]: emptyStream() },
      isStreaming: true,
      runLifecycle: { ...state.runLifecycle, [conversationId]: 'running' },
      streamingConversationId: conversationId,
      currentRunId: null,
      pendingRunClientMessageId: userMessage.id,
      lastAppliedEventId: null,
      statusPhase: null,
      streamConnection: 'connected',
      errors: { ...state.errors, [conversationId]: null },
      lastRunStatus: null,
      todosByConversation: {
        ...state.todosByConversation,
        [conversationId]: [],
      },
      toolStartedMap: {},
      toolResultMap: {},
      pendingConfirmMap: {},
      pendingAsk: null,
      // Keep existing failover events so historical banners stay anchored to their turns
      failoverEvents: state.failoverEvents,
      retryEvents: { ...state.retryEvents, [conversationId]: null },
      turnUsage: { ...state.turnUsage, [conversationId]: null },
    }))

    const { batchedSet, flush } = createBatcher(
      set as (updater: (s: MessageStore) => Partial<MessageStore>) => void,
    )
    let sawDone = false
    let sawPausedDone = false
    let activeRunConflict: ApiError | null = null
    let conflictRerouteInProgress = false
    activeStreamController?.abort()
    const controller = new AbortController()
    activeStreamController = controller

    // onRunId is fired by streamMessages the moment the POST returns a
    // run id (the JSON-then-tail path, which is the production path
    // through the Next.js SSE proxy). We use it to:
    //   - set `currentRunId` so `finalizeCompletedStream` can stamp
    //     `run_id` onto the optimistic assistant / tool messages — without
    //     this, "fork from this message" is disabled for a just-finished
    //     turn until the next bootstrap/reload.
    //   - backfill `run_id` on the optimistic user message we appended
    //     above, so the user message is forkable too.
    const handleRunId = (runId: string) => {
      set((s) => {
        const ownsThisSend =
          ownsStreamingConversation(s, conversationId) &&
          s.pendingRunClientMessageId === userMessage.id
        const list = s.messages[conversationId] ?? []
        const startIdx = list.findIndex((m) => m.id === userMessage.id)
        const nextList =
          startIdx < 0
            ? list
            : list.map((m, idx) => {
                if (ownsThisSend) {
                  return idx >= startIdx && m.seq === undefined && !m.run_id
                    ? { ...m, run_id: runId }
                    : m
                }
                return idx === startIdx && m.seq === undefined && !m.run_id
                  ? { ...m, run_id: runId }
                  : m
              })
        if (!ownsThisSend) {
          return {
            messages: { ...s.messages, [conversationId]: nextList },
          }
        }
        return {
          currentRunId: runId,
          stopAllStatus: { ...s.stopAllStatus, [conversationId]: null },
          messages: { ...s.messages, [conversationId]: nextList },
        }
      })
    }
    const streamOptions = {
      ...(options ?? {}),
      client_message_id: userMessage.id,
      onRunId: handleRunId,
    }

    let streamSource = streamMessages(
      client,
      conversationId,
      content,
      attachmentIds,
      controller.signal,
      streamOptions,
    )

    let processed = 0
    try {
      outer: for (;;) {
        for await (const event of streamSource) {
          // Drop late events once another send owns the shared stream flags.
          if (!ownsStreamingConversation(get(), conversationId)) {
            break outer
          }
          if (event.event_id && get().lastAppliedEventId) {
            if (compareEventIds(event.event_id, get().lastAppliedEventId!) <= 0) continue
          }

          if (event.type === 'artifact') {
            const artifactData = event.data as unknown as ArtifactEventData
            applyArtifactSseEvent(conversationId, artifactData.artifact)
          } else if (event.type === 'citation') {
            const citationData = event.data as unknown as import('../types').CitationData
            useCitationStore.getState().addCitation(conversationId, citationData)
          } else if (event.type === 'model_retry') {
            get().setRetryEvent(conversationId, event as RetryEvent)
            set((s) => ({
              lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
            }))
            continue
          } else if (event.type === 'model_failover') {
            get().clearRetryEvent(conversationId)
            const failoverEvent: FailoverEvent = {
              ...(event as FailoverEvent),
              run_id: (event as FailoverEvent).run_id ?? get().currentRunId,
            }
            get().appendFailoverEvent(conversationId, failoverEvent)
            set((s) => ({
              lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
            }))
            continue
          } else if (event.type === 'error') {
            if (get().cancellingConversationIds[conversationId]) {
              continue
            }
            const errData = event.data as ErrorEventData
            get().clearRetryEvent(conversationId)
            const isActiveRunConflict = errData.error_code === 'active_run_conflict'
            const isTextOnly =
              (attachmentIds?.length ?? 0) === 0 && (attachments?.length ?? 0) === 0
            if (!sawDone && isActiveRunConflict && isTextOnly) {
              flush()
              await get().loadMessages(client, conversationId, {
                force: true,
                preserveOtherConversationStream: true,
              })
              const refreshed = get()
              const refreshedLifecycle = refreshed.runLifecycle[conversationId]
              const canReroute =
                ownsStreamingConversation(refreshed, conversationId) &&
                refreshed.currentRunId !== null &&
                (refreshedLifecycle === 'running' ||
                  refreshedLifecycle === 'paused_hitl' ||
                  refreshedLifecycle === 'resuming_hitl')
              if (canReroute) {
                conflictRerouteInProgress = true
                if (await get().steer(client, conversationId, content)) return
                conflictRerouteInProgress = false
              }
            }
            if (isActiveRunConflict) {
              flush()
              activeRunConflict = new ApiError(errData.message, 409, 'active_run_conflict', errData)
              set((s) => {
                const owns = ownsStreamingConversation(s, conversationId)
                return {
                  messages: {
                    ...s.messages,
                    [conversationId]: (s.messages[conversationId] ?? []).filter(
                      (message) => message.id !== userMessage.id,
                    ),
                  },
                  errors: { ...s.errors, [conversationId]: null },
                  runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
                  ...(owns
                    ? {
                        streamAgents: {},
                        toolStartedMap: {},
                        toolResultMap: {},
                        isStreaming: false,
                        pendingConfirmMap: {},
                        pendingAsk: null,
                        streamingConversationId: null,
                        currentRunId: null,
                        pendingRunClientMessageId: null,
                        statusPhase: null,
                        streamConnection: null,
                      }
                    : {}),
                }
              })
              break outer
            }
            flush()
            let didTerminal = false
            set((s) => {
              const owns = ownsStreamingConversation(s, conversationId)
              if (owns) didTerminal = true
              return {
                messages: {
                  ...s.messages,
                  [conversationId]: appendErroredAssistantTurn(s, conversationId, errData),
                },
                errors: {
                  ...s.errors,
                  [conversationId]: { runId: s.currentRunId ?? '', data: errData },
                },
                pendingSteers: {
                  ...s.pendingSteers,
                  [conversationId]: failedPendingSteers(s, conversationId),
                },
                ...(owns
                  ? {
                      streamAgents: {},
                      toolStartedMap: {},
                      toolResultMap: {},
                      isStreaming: false,
                      pendingConfirmMap: {},
                      pendingAsk: null,
                      streamingConversationId: null,
                      currentRunId: null,
                      pendingRunClientMessageId: null,
                      statusPhase: null,
                      streamConnection: null,
                      runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
                      lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
                    }
                  : {}),
              }
            })
            if (didTerminal) maybeMarkUnreadOnTerminal(get, conversationId)
            break outer
          } else if (event.type === 'done') {
            get().clearRetryEvent(conversationId)
            const usage = (event.data as Record<string, unknown>).usage as
              import('../types').UsageSummary | undefined
            const paused = (event.data as Record<string, unknown>).paused === true
            if (!ownsStreamingConversation(get(), conversationId)) break outer
            const usageUpdate: Partial<MessageStore> = {
              lastAppliedEventId: nextEventId(get().lastAppliedEventId, event.event_id),
            }
            if (usage) {
              usageUpdate.turnUsage = {
                ...get().turnUsage,
                [conversationId]: usage.turn,
              }
              usageUpdate.sessionUsage = {
                ...get().sessionUsage,
                [conversationId]: usage.session,
              }
              usageUpdate.contextWindow = {
                ...get().contextWindow,
                [conversationId]: usage.context_window,
              }
              usageUpdate.contextTokens = {
                ...get().contextTokens,
                [conversationId]: usage.context_tokens ?? null,
              }
            }
            set(usageUpdate)
            if (paused) {
              sawPausedDone = true
            } else {
              sawDone = true
            }
            break outer
          } else if (event.type === 'injected_message') {
            const d = event.data as InjectedMessageData
            // Flush batched stream mutations so the commit reads fully-applied
            // streamAgents, not a stale snapshot.
            flush()
            if (!ownsStreamingConversation(get(), conversationId)) break outer
            set((s) => ({
              lastAppliedEventId: nextEventId(s.lastAppliedEventId, event.event_id),
            }))
            get().__commitTurnAndInject(conversationId, d)
            continue
          }

          batchedSet((s) => applyStreamEvent(s, event))
          if (++processed % YIELD_EVERY === 0) {
            await yieldToEventLoop()
          }
        }
        break outer
      }
      const liveRunId = get().currentRunId
      if (
        !sawDone &&
        !sawPausedDone &&
        !activeRunConflict &&
        liveRunId &&
        ownsStreamingConversation(get(), conversationId) &&
        !get().cancellingConversationIds[conversationId]
      ) {
        await consumeRunStream(
          client,
          conversationId,
          liveRunId,
          get().lastAppliedEventId ?? undefined,
          set,
          get,
          controller.signal,
        )
      }
    } catch (err) {
      if (conflictRerouteInProgress) throw err
      if ((err as Error).name === 'AbortError') return
      const runId = get().currentRunId
      if (
        runId &&
        ownsStreamingConversation(get(), conversationId) &&
        !get().cancellingConversationIds[conversationId]
      ) {
        const isNotFound = err instanceof ApiError && err.status === 404
        if (!isNotFound) {
          set({
            streamConnection: browserIsOnline() ? 'reconnecting' : 'disconnected',
          })
        }
        await consumeRunStream(
          client,
          conversationId,
          runId,
          get().lastAppliedEventId ?? undefined,
          set,
          get,
          controller.signal,
          isNotFound ? err : undefined,
        )
        return
      }
      set((s) => {
        const owns = ownsStreamingConversation(s, conversationId)
        return {
          ...(owns
            ? {
                isStreaming: false,
                pendingConfirmMap: {},
                pendingAsk: null,
                streamingConversationId: null,
                currentRunId: null,
                pendingRunClientMessageId: null,
                streamConnection: null,
                runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
              }
            : {}),
        }
      })
      return
    } finally {
      flush()
      if (activeStreamController === controller) {
        activeStreamController = null
      }
    }

    if (activeRunConflict) throw activeRunConflict

    if (sawDone || sawPausedDone) {
      const lastState = get()
      if (
        !lastState.errors[conversationId] &&
        ownsStreamingConversation(lastState, conversationId)
      ) {
        if (sawPausedDone) {
          await finalizePausedStream(get, set, conversationId)
        } else {
          await finalizeCompletedStream(get, set, conversationId)
        }
      }
    }
  },

  async steer(client, conversationId, content) {
    const text = content.trim()
    if (!text) return false
    const state = get()
    const lifecycle = state.runLifecycle[conversationId]
    const canSteer =
      lifecycle === 'running' ||
      lifecycle === 'paused_hitl' ||
      lifecycle === 'resuming_hitl' ||
      (state.isStreaming && state.streamingConversationId === conversationId)
    if (!canSteer) return false

    // A sent-but-not-yet-injected steer is held in pendingSteers (rendered as a
    // chip above the input box), NOT in the transcript. cubeloop injects it into
    // history at its next safe point and emits an injected_message SSE event,
    // at which point it gets committed into messages (handled elsewhere).
    // Streaming state is left untouched — the run keeps going. If the endpoint
    // reports the run was NOT steered (already finished / not in this process),
    // remove the pending entry.
    const steerId = nextMessageId('steer')
    const createdAt = new Date().toISOString()
    set((s) => ({
      pendingSteers: {
        ...s.pendingSteers,
        [conversationId]: [
          ...(s.pendingSteers[conversationId] ?? []),
          { steerId, text, state: 'submitting', createdAt },
        ],
      },
    }))

    const removePending = () =>
      set((s) => ({
        pendingSteers: {
          ...s.pendingSteers,
          [conversationId]: (s.pendingSteers[conversationId] ?? []).filter(
            (p) => p.steerId !== steerId,
          ),
        },
      }))

    try {
      const res = await steerRun(client, conversationId, text, steerId)
      if (res.status === 'no_active_run' || res.status === 'cancelled' || res.status === 'failed') {
        removePending()
        return false
      }
      if (res.status === 'injected' || injectedSteerIds.has(steerId)) {
        removePending()
        if (
          res.status === 'injected' &&
          !(get().messages[conversationId] ?? []).some(
            (message) => message.role === 'user' && message.metadata?.steer_id === steerId,
          )
        ) {
          await get().loadMessages(client, conversationId, {
            force: true,
            preserveOtherConversationStream: true,
          })
        }
        return true
      }
      set((s) => ({
        pendingSteers: {
          ...s.pendingSteers,
          [conversationId]: (s.pendingSteers[conversationId] ?? []).map((pending) =>
            pending.steerId === steerId
              ? {
                  ...pending,
                  state:
                    res.status === 'queued' || res.status === 'dispatched'
                      ? res.status
                      : 'dispatched',
                }
              : pending,
          ),
        },
      }))
      return true
    } catch (err) {
      console.error('Failed to steer run:', err)
      removePending()
      throw err
    }
  },

  async cancelSteer(client, conversationId, steerId) {
    const removed = get().pendingSteers[conversationId]?.find(
      (pending) => pending.steerId === steerId,
    )
    set((s) => ({
      pendingSteers: {
        ...s.pendingSteers,
        [conversationId]: (s.pendingSteers[conversationId] ?? []).filter(
          (p) => p.steerId !== steerId,
        ),
      },
    }))
    const restoreRemoved = () => {
      if (removed) {
        set((s) => {
          const current = s.pendingSteers[conversationId] ?? []
          if (current.some((pending) => pending.steerId === steerId)) return s
          return {
            pendingSteers: {
              ...s.pendingSteers,
              [conversationId]: [...current, removed].sort(
                (left, right) =>
                  left.createdAt.localeCompare(right.createdAt) ||
                  left.steerId.localeCompare(right.steerId),
              ),
            },
          }
        })
      }
    }
    try {
      for (let attempt = 0; attempt < CANCEL_STEER_MAX_ATTEMPTS; attempt++) {
        const result = await cancelSteer(client, conversationId, steerId)
        if (result.status === 'cancelled') return true
        if (result.status !== 'accepted') return false
        if (attempt + 1 < CANCEL_STEER_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_INTERVAL_MS))
        }
      }
      restoreRemoved()
      return false
    } catch (err) {
      console.error('Failed to cancel steer:', err)
      restoreRemoved()
      await get().loadMessages(client, conversationId, {
        force: true,
        preserveOtherConversationStream: true,
      })
      return false
    }
  },

  // Commit the in-flight assistant turn into history at the point cubeloop
  // injected the steer, then append the steer user message right after, reset
  // the streaming buckets so subsequent deltas form a fresh bubble, and drop the
  // matching pending entry. This keeps the live transcript ordering identical to
  // a reload from the checkpointer (steer interleaved between assistant turns).
  __commitTurnAndInject(conversationId, data) {
    injectedSteerIds.add(data.steer_id)
    const state = get()
    // Idempotency: if this steer is already committed, no-op (replay-safe).
    const already = (state.messages[conversationId] ?? []).some(
      (m) => m.role === 'user' && m.metadata?.steer_id === data.steer_id,
    )
    if (already) {
      set((s) => ({
        pendingSteers: {
          ...s.pendingSteers,
          [conversationId]: (s.pendingSteers[conversationId] ?? []).filter(
            (pending) => pending.steerId !== data.steer_id,
          ),
        },
      }))
      return
    }

    const ownsStream = ownsStreamingConversation(state, conversationId)
    const runId = ownsStream ? state.currentRunId : null
    const { assistantMessage, toolMessages } = ownsStream
      ? buildTurnMessages(
          state.streamAgents,
          state.toolResultMap,
          state.turnUsage[conversationId] ?? null,
          'stop',
          runId,
          null,
          committedToolCallIdsFor(state.messages[conversationId]),
        )
      : { assistantMessage: null, toolMessages: [] }
    const mainHasContent = !!assistantMessage && assistantMessage.content.length > 0

    const steerMessage: UserMessageType = {
      id: nextMessageId('user-steer'),
      role: 'user',
      content: [{ type: 'text', text: data.content }],
      timestamp: Date.now() / 1000,
      ...(runId ? { run_id: runId } : {}),
      metadata: {
        steer_id: data.steer_id,
        // Group-chat sender identity (present only for group chats) so the
        // SenderBadge renders live, matching what history returns on refresh.
        ...(data.sender_user_id && data.sender_display_name
          ? {
              sender_user_id: data.sender_user_id,
              sender_display_name: data.sender_display_name,
            }
          : {}),
        ...(data.source === 'background_task'
          ? {
              source: data.source,
              ...(data.notice_id ? { notice_id: data.notice_id } : {}),
              ...(data.execution_generation !== undefined
                ? { execution_generation: data.execution_generation }
                : {}),
            }
          : {}),
      },
    }

    set((s) => ({
      messages: {
        ...s.messages,
        [conversationId]: [
          ...(s.messages[conversationId] ?? []),
          // Only the assistant bubble is gated on having content (avoid an empty
          // bubble when a steer drains before any text). Tool results always
          // commit — they must not be lost from the live view if a steer lands
          // right after a tool boundary.
          ...(mainHasContent ? [assistantMessage as AssistantMessageType] : []),
          ...toolMessages,
          steerMessage,
        ],
      },
      ...(ownsStreamingConversation(s, conversationId)
        ? { streamAgents: { [MAIN_AGENT_KEY]: emptyStream() } }
        : {}),
      pendingSteers: {
        ...s.pendingSteers,
        [conversationId]: (s.pendingSteers[conversationId] ?? []).filter(
          (p) => p.steerId !== data.steer_id,
        ),
      },
    }))
  },

  async cancelStream(client, conversationId) {
    const state = get()
    const hasPendingHitl =
      state.pendingAsk !== null || Object.keys(state.pendingConfirmMap).length > 0
    const ownsConversation = state.streamingConversationId === conversationId
    const pendingRunId =
      state.pendingAsk?.run_id ?? Object.values(state.pendingConfirmMap)[0]?.run_id ?? null
    let targetRunId: string | null = state.currentRunId ?? pendingRunId
    if (state.cancellingConversationIds[conversationId]) return
    if (!ownsConversation || (!state.isStreaming && !hasPendingHitl)) return

    set((s) => ({
      cancellingConversationIds: { ...s.cancellingConversationIds, [conversationId]: true },
      runLifecycle: { ...s.runLifecycle, [conversationId]: 'stopping' },
    }))

    if (!targetRunId) {
      targetRunId = await waitForPendingRunId(client, conversationId)
      if (!targetRunId) {
        set((s) => ({
          cancellingConversationIds: withoutConversationFlag(
            s.cancellingConversationIds,
            conversationId,
          ),
          runLifecycle:
            s.isStreaming && s.streamingConversationId === conversationId
              ? { ...s.runLifecycle, [conversationId]: 'running' }
              : s.runLifecycle,
        }))
        throw new Error('Could not identify the active run. Stop was not applied.')
      }
    }

    try {
      await cancelActiveRun(client, conversationId, targetRunId)
    } catch (err) {
      set((s) => ({
        cancellingConversationIds: withoutConversationFlag(
          s.cancellingConversationIds,
          conversationId,
        ),
        runLifecycle: {
          ...s.runLifecycle,
          [conversationId]: hasPendingHitl ? 'paused_hitl' : 'running',
        },
      }))
      throw err
    }

    const replacedByOtherConversation =
      get().streamingConversationId !== null && get().streamingConversationId !== conversationId
    if (replacedByOtherConversation) {
      const isIdle = await waitForConversationIdle(client, conversationId, get)
      if (!isIdle) return
      if (!(await reconcileAfterStop(client, conversationId, get))) return
      set((s) => ({
        cancellingConversationIds: withoutConversationFlag(
          s.cancellingConversationIds,
          conversationId,
        ),
        runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
        pendingSteers: {
          ...s.pendingSteers,
          [conversationId]: (s.pendingSteers[conversationId] ?? []).map((pending) => ({
            ...pending,
            state: 'failed',
          })),
        },
      }))
      return
    }

    if (!state.isStreaming) {
      activeStreamController?.abort()
      activeStreamController = null
      set({ streamConnection: null })
      const isIdle = await waitForConversationIdle(client, conversationId, get)
      if (!isIdle) return
      if (!(await reconcileAfterStop(client, conversationId, get))) return
      set((s) => {
        const otherOwns =
          s.streamingConversationId !== null && s.streamingConversationId !== conversationId
        return {
          cancellingConversationIds: withoutConversationFlag(
            s.cancellingConversationIds,
            conversationId,
          ),
          runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
          ...(otherOwns
            ? {}
            : {
                pendingConfirmMap: {},
                pendingAsk: null,
                streamingConversationId: null,
                currentRunId: null,
                streamConnection: null,
              }),
          pendingSteers: {
            ...s.pendingSteers,
            [conversationId]: (s.pendingSteers[conversationId] ?? []).map((pending) => ({
              ...pending,
              state: 'failed',
            })),
          },
        }
      })
      return
    }

    // Stop consuming the stream first so no late event mutates streamAgents
    // after we snapshot it below.
    activeStreamController?.abort()
    activeStreamController = null

    // Persist whatever was streamed so far as a cancelled assistant turn so
    // the partial content stays visible — otherwise it vanishes the moment
    // isStreaming flips false and only reappears after a reload (which reads
    // the checkpointer). Skip when nothing was produced to avoid an empty
    // bubble.
    const mainStream = get().streamAgents[MAIN_AGENT_KEY]
    const hasContent =
      !!mainStream &&
      (mainStream.blocks.length > 0 ||
        mainStream.text.length > 0 ||
        mainStream.thinking.length > 0 ||
        mainStream.toolResults.length > 0)

    if (hasContent) {
      await finalizeCompletedStream(get, set, conversationId, 'aborted')
    } else {
      set((s) => {
        const otherOwns =
          s.streamingConversationId !== null && s.streamingConversationId !== conversationId
        if (otherOwns) {
          return {
            pendingSteers: {
              ...s.pendingSteers,
              [conversationId]: failedPendingSteers(s, conversationId),
            },
          }
        }
        return {
          isStreaming: false,
          runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
          pendingConfirmMap: {},
          pendingAsk: null,
          streamingConversationId: null,
          currentRunId: null,
          pendingRunClientMessageId: null,
          statusPhase: null,
          streamConnection: null,
          pendingSteers: {
            ...s.pendingSteers,
            [conversationId]: failedPendingSteers(s, conversationId),
          },
        }
      })
      maybeMarkUnreadOnTerminal(get, conversationId)
    }

    const isIdle = await waitForConversationIdle(client, conversationId, get)
    if (!isIdle) return
    if (!(await reconcileAfterStop(client, conversationId, get))) return
    set((s) => ({
      cancellingConversationIds: withoutConversationFlag(
        s.cancellingConversationIds,
        conversationId,
      ),
      runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
      pendingSteers: {
        ...s.pendingSteers,
        [conversationId]: (s.pendingSteers[conversationId] ?? []).map((pending) => ({
          ...pending,
          state: 'failed',
        })),
      },
    }))
  },

  clearStream() {
    // Abort any in-flight SSE so a late terminalization cannot mark unread
    // after logout (or otherwise race the UI into a half-live stream).
    activeStreamController?.abort()
    activeStreamController = null
    set({
      streamAgents: {},
      pendingSteers: {},
      backgroundTasks: {},
      backgroundEvents: {},
      backgroundEventCursor: {},
      backgroundEventsHasMore: {},
      backgroundSummary: {},
      executionGeneration: {},
      stopAllStatus: {},
      runControl: {},
      refreshingBackground: {},
      backgroundRefreshError: {},
      runLifecycle: {},
      streamConnection: null,
      isStreaming: false,
      pendingConfirmMap: {},
      pendingAsk: null,
      cancellingConversationIds: {},
      retryEvents: {},
      streamingConversationId: null,
      currentRunId: null,
      pendingRunClientMessageId: null,
      lastAppliedEventId: null,
      statusPhase: null,
      todosByConversation: {},
      todoLiveNonceByConversation: {},
      toolStartedMap: {},
      toolResultMap: {},
    })
  },

  clearLastRunStatus() {
    set({ lastRunStatus: null })
  },

  syncConversationRunStatuses(conversations) {
    if (conversations.length === 0) return
    set((s) => {
      let changed = false
      const next = { ...s.runLifecycle }
      for (const convo of conversations) {
        if (convo.active_run_status === undefined) continue
        const current = next[convo.id]
        const isLocallyStreaming = s.isStreaming && s.streamingConversationId === convo.id
        let target: RunLifecycle
        if (convo.active_run_status === 'running') {
          if (current === 'stopping' || current === 'resuming_hitl') continue
          target = 'running'
        } else if (convo.active_run_status === 'paused_hitl') {
          if (current === 'stopping' || current === 'resuming_hitl') continue
          target = 'paused_hitl'
        } else {
          if (isLocallyStreaming || current === 'stopping' || current === 'resuming_hitl') continue
          target = 'idle'
        }
        if (current !== target) {
          next[convo.id] = target
          changed = true
        }
      }
      return changed ? { runLifecycle: next } : {}
    })
  },

  applyConversationRunStatusEvent(payload) {
    const { conversation_id: conversationId, status } = payload
    if (!conversationId) return
    if (status === 'running') {
      set((s) => {
        if (s.runLifecycle[conversationId] === 'stopping') return {}
        if (s.runLifecycle[conversationId] === 'running') return {}
        return {
          runLifecycle: { ...s.runLifecycle, [conversationId]: 'running' },
        }
      })
      return
    }
    if (status === 'paused_hitl') {
      set((s) => {
        if (s.runLifecycle[conversationId] === 'paused_hitl') return {}
        return {
          runLifecycle: { ...s.runLifecycle, [conversationId]: 'paused_hitl' },
        }
      })
      return
    }
    // Terminal status: completed / failed / cancelled.
    set((s) => {
      if (s.runLifecycle[conversationId] === 'idle') return {}
      return {
        runLifecycle: { ...s.runLifecycle, [conversationId]: 'idle' },
      }
    })
    maybeMarkUnreadOnTerminal(get, conversationId)
  },

  markUnread(conversationId) {
    const userId = currentUnreadUserId()
    const prev = get().unreadConversationIds
    if (prev[conversationId]) return
    const at = Date.now()
    const next: UnreadConversationIds = { ...prev, [conversationId]: true }
    set({ unreadConversationIds: next })
    unreadMarkAt[conversationId] = at
    if (userId) publishMark(userId, conversationId, at)
  },

  clearUnread(conversationId) {
    const userId = currentUnreadUserId()
    const prev = get().unreadConversationIds
    const before = unreadMarkAt[conversationId] ?? Date.now()
    if (!prev[conversationId]) {
      // Still publish clear so a peer that marked while we are present drops it.
      if (userId) publishClear(userId, conversationId, before)
      return
    }
    const next: UnreadConversationIds = { ...prev }
    delete next[conversationId]
    delete unreadMarkAt[conversationId]
    set({ unreadConversationIds: next })
    if (userId) publishClear(userId, conversationId, before)
  },

  resetUnread(options) {
    const userId = currentUnreadUserId()
    for (const id of Object.keys(unreadMarkAt)) delete unreadMarkAt[id]
    set({ unreadConversationIds: {} })
    if (options?.clearStorage && userId) clearUnreadStorage(userId)
  },

  __applyUnreadRemote(event) {
    if (event.type === 'mark') {
      // Another tab marked C — if this tab is focused on C, treat as read and
      // push a clear so the marker tab drops the dot (scoped to this mark's `at`).
      if (!isAwayFromConversation(event.conversationId)) {
        const userId = currentUnreadUserId()
        const prev = get().unreadConversationIds
        if (prev[event.conversationId]) {
          const next: UnreadConversationIds = { ...prev }
          delete next[event.conversationId]
          delete unreadMarkAt[event.conversationId]
          set({ unreadConversationIds: next })
        }
        if (userId) publishClear(userId, event.conversationId, event.at)
        return
      }
      const prev = get().unreadConversationIds
      const existingAt = unreadMarkAt[event.conversationId]
      if (prev[event.conversationId] && existingAt !== undefined && existingAt >= event.at) {
        return
      }
      set({
        unreadConversationIds: { ...prev, [event.conversationId]: true },
      })
      unreadMarkAt[event.conversationId] = event.at
      return
    }

    if (event.type === 'clear') {
      const prev = get().unreadConversationIds
      if (!prev[event.conversationId]) return
      const localAt = unreadMarkAt[event.conversationId]
      // Ignore stale clears that predate a newer local mark.
      if (localAt !== undefined && localAt > event.before) return
      const next: UnreadConversationIds = { ...prev }
      delete next[event.conversationId]
      delete unreadMarkAt[event.conversationId]
      set({ unreadConversationIds: next })
      return
    }

    // type === 'replace' (storage fallback): merge carefully, strip present focus.
    let next = event.ids
    const activeId = useConversationStore.getState().activeId
    if (activeId && next[activeId] && !isAwayFromConversation(activeId)) {
      next = { ...next }
      delete next[activeId]
      // Correct storage / peers that still hold the focused id.
      const userId = currentUnreadUserId()
      if (userId) publishClear(userId, activeId, Date.now())
    }
    if (unreadMapsEqual(get().unreadConversationIds, next)) return
    // Best-effort timestamps for ids introduced via storage replace.
    const now = Date.now()
    for (const id of Object.keys(next)) {
      if (unreadMarkAt[id] === undefined) unreadMarkAt[id] = now
    }
    for (const id of Object.keys(unreadMarkAt)) {
      if (!next[id]) delete unreadMarkAt[id]
    }
    set({ unreadConversationIds: next })
  },

  __applyEvent(event: AgentEvent) {
    set((s) => applyStreamEvent(s, event) as MessageStore)
  },

  __resetUnreadSessionForTests() {
    // Avoid treating auth nulling below as a real logout (which disables merge).
    skipUnreadAuthRebind = true
    mergePendingOnNextBind = true
    boundUserId = null
    if (unsubRemote) {
      unsubRemote()
      unsubRemote = null
    }
    for (const id of Object.keys(unreadMarkAt)) delete unreadMarkAt[id]
    set({ unreadConversationIds: {} })
    useAuthStore.setState({ user: null, isLoading: false, error: null })
    skipUnreadAuthRebind = false
  },
}))

/** Multi-tab unread bind state (module-local). */
let unsubRemote: (() => void) | null = null
let boundUserId: string | null = null
/**
 * Merge in-memory marks only for the first auth hydrate (stream may finish
 * while loadMe is still in flight). After a real logout (user → null), a
 * late stream terminalization must NOT seed the next user's scoped map.
 */
let mergePendingOnNextBind = true
/** Test-only: suppress auth-driven rebind while resetting session fixtures. */
let skipUnreadAuthRebind = false

function rebindUnreadForUser(userId: string | null, prevUserId: string | null): void {
  if (unsubRemote) {
    unsubRemote()
    unsubRemote = null
  }
  // Leaving any authenticated session (logout, expiry → null, or A→B switch):
  // abort in-flight SSE so a late terminalization cannot mark under the next user.
  if (prevUserId !== null && prevUserId !== userId) {
    useMessageStore.getState().clearStream()
  }
  boundUserId = userId
  if (!userId) {
    // Drop memory so the next user cannot see the previous user's badges.
    for (const id of Object.keys(unreadMarkAt)) delete unreadMarkAt[id]
    useMessageStore.setState({ unreadConversationIds: {} })
    if (prevUserId !== null) {
      // Logout / session end — discard any marks that land while logged out.
      mergePendingOnNextBind = false
    }
    return
  }

  const stored = loadUnreadMap(userId)
  let merged: UnreadConversationIds = stored
  if (prevUserId === null && mergePendingOnNextBind) {
    // First hydrate (or cold start): keep marks from streams that completed
    // while user was still null.
    const pending = useMessageStore.getState().unreadConversationIds
    merged = { ...stored, ...pending }
  } else {
    // User switch, or post-logout bind: never carry the previous session's map.
    for (const id of Object.keys(unreadMarkAt)) delete unreadMarkAt[id]
  }
  mergePendingOnNextBind = false
  const now = Date.now()
  for (const id of Object.keys(merged)) {
    if (unreadMarkAt[id] === undefined) unreadMarkAt[id] = now
  }
  useMessageStore.setState({ unreadConversationIds: merged })
  saveUnreadMap(userId, merged)
  if (typeof window !== 'undefined') {
    unsubRemote = subscribeUnreadSync(userId, (event) => {
      if (boundUserId !== userId) return
      useMessageStore.getState().__applyUnreadRemote(event)
    })
  }
}

// Hydrate per-conversation runLifecycle whenever the conversation list refreshes
// with server-supplied `active_run_status` fields.
useConversationStore.subscribe((state, prev) => {
  if (state.conversations === prev.conversations) return
  useMessageStore.getState().syncConversationRunStatuses(state.conversations)
})

// Browser: bind unread persistence to the authenticated user.
if (typeof window !== 'undefined') {
  dropLegacyUnreadStorage()
  rebindUnreadForUser(currentUnreadUserId(), null)
  useAuthStore.subscribe((state, prev) => {
    if (skipUnreadAuthRebind) return
    const nextId = state.user?.id ?? null
    const prevId = prev.user?.id ?? null
    if (nextId === prevId) return
    rebindUnreadForUser(nextId, prevId)
  })
}
