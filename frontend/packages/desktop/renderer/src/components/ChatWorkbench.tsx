import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronUp,
  Cloud,
  FileText,
  FolderOpen,
  Globe,
  Laptop,
  ListChecks,
  Loader2,
  PanelRight,
  Share2,
  Shield,
  Table2,
  TerminalSquare,
  Workflow,
} from 'lucide-react'
import {
  AssistantMessageContainer,
  BackgroundTaskNoticeRow,
  CHAT_COLUMN_CLASS,
  ComposerSendButton,
  ComposerShell,
  ComposerStopButton,
  PromptCardGrid,
  StreamingDots,
  ThinkingBlock,
  ToolCallGroupShell,
  ToolCallRow,
  UserMessageBubble,
  getStreamingToolParamSummary,
  getToolIcon,
  getToolParamSummary,
  type PromptCardItem,
} from '@cubeplex/ui'
import {
  getTextContent,
  getToolResultPreviewContent,
  humanizeToolName,
  type ApiClient,
  type BackgroundTaskEvent,
  type ContentBlock,
  type ExecutionTargetType,
  type Message,
  type PendingHitl,
  type ThinkingLevel,
  type TodoItem,
  type ToolResultMessage,
  type UsageSummary,
} from '@cubeplex/core'
import type { AuthorizedRoot, BrowserTabItem, DesktopLocale, DesktopPlatform } from '@shared/types'
import { t } from '../lib/i18n'
import { te } from '../lib/i18nExtended'
import {
  buildMessageWithContext,
  detectAtMentionQuery,
  filterContextCandidates,
  type ContextReference,
  type SelectedSkillChip,
} from '../lib/contextMentions'
import {
  isRichToolCard,
  type FailoverBannerItem,
  type PendingSteerItem,
  type RetryBannerState,
} from '../lib/streamSteerAndRetry'
import {
  filterSlashCommands,
  type SlashCommandItem,
  type WorkspacePresetSummary,
} from '../lib/composerHelpers'
import {
  foldDesktopToolActivity,
  groupDesktopMessages,
  type DesktopActivityBlock,
} from '../lib/messageDisplay'
import {
  buildTurnNavItems,
  indexTurnMessages,
  scrollDeltaForTurn,
  type TurnNavItem,
} from '../lib/turnNav'
import {
  AttachmentChips,
  DesktopComposerAddMenu,
  ModelEffortPicker,
  SlashCommandMenu,
  type PendingAttachmentItem,
} from './ComposerExtras'
import { ComposerContextAndSkillChips, ContextReferenceMenu } from './ContextReferenceMenu'
import { DesktopMemberStrip, DesktopSenderBadge, DesktopShareModal } from './GroupChatExtras'
import { HitlCard } from './HitlCard'
import { MarkdownContent } from './MarkdownContent'
import {
  CitationsBar,
  CompactionMarker,
  MessageActionBar,
  MessageAttachments,
} from './MessageExtras'
import { RichToolCard } from './RichToolCards'
import { PendingSteersBar, RetryFailoverBanners } from './StreamStatusBanners'
import { TaskProgressStrip } from './TaskProgressStrip'
import { TokenUsageBar } from './TokenUsageBar'
import { TurnNavRail } from './TurnNavRail'

export type ApprovalMode = 'ask' | 'trust_session' | 'full_auto'

interface ChatWorkbenchProps {
  workspaceId?: string | null
  conversationId: string | null
  title: string
  messages: Message[]
  loadingMessages: boolean
  hasOlderMessages: boolean
  loadingOlderMessages: boolean
  onLoadEarlier: () => void
  isStreaming: boolean
  statusPhase?: string | null
  pendingHitl?: PendingHitl | null
  onSubmitAskUser?: (
    questionId: string,
    answers: Record<string, string | string[]>,
  ) => Promise<void>
  onSubmitSandboxConfirm?: (
    questionId: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ) => Promise<void>
  todos?: TodoItem[]
  usageSummary?: UsageSummary | null
  modelPresets?: WorkspacePresetSummary[]
  selectedModelKey?: string | null
  onSelectModelKey?: (key: string | null) => void
  thinkingLevel?: ThinkingLevel
  onChangeThinkingLevel?: (level: ThinkingLevel) => void
  slashCommands?: SlashCommandItem[]
  pendingAttachments?: PendingAttachmentItem[]
  onAttachFiles?: (files: File[]) => void
  onRemoveAttachment?: (localId: string) => void
  baseUrl?: string
  apiClient?: ApiClient | null
  locale?: DesktopLocale
  error: string | null
  executionTarget: ExecutionTargetType
  onChangeExecutionTarget: (target: ExecutionTargetType) => void
  approvalMode: ApprovalMode
  onChangeApprovalMode: (mode: ApprovalMode) => void
  hasLocalDevice: boolean
  platform: DesktopPlatform
  rightPanelOpen: boolean
  onToggleRightPanel: () => void
  activeCloudSandboxTab?: 'files' | 'browser' | 'terminal' | null
  onOpenCloudSandboxTab?: (tab: 'files' | 'browser' | 'terminal') => void
  onSend: (content: string) => Promise<boolean>
  onSteer?: (content: string) => Promise<boolean>
  onCancelSteer?: (steerId: string) => void
  onRetrySteer?: (steerId: string) => void
  pendingSteers?: PendingSteerItem[]
  retryBanner?: RetryBannerState | null
  failoverBanners?: FailoverBannerItem[]
  onDismissFailover?: (id: string) => void
  streamDisconnected?: boolean
  streamDisconnectedMessage?: string | null
  onRetryConnection?: () => void
  retryingConnection?: boolean
  onStop: () => void
  onForkRun?: (runId: string) => Promise<void>
  onOpenArtifact?: (artifactId: string) => void
  onOpenBackgroundTasks?: () => void
  backgroundTasksCount?: number
  isGroupChat?: boolean
  authorizedRoots?: AuthorizedRoot[]
  authorizedTabs?: BrowserTabItem[]
  externalMentionRef?: { seq: number; ref: ContextReference } | null
  onOpenExternalUrl: (url: string) => void
}

function DesktopBackgroundTaskNotice({
  event,
  locale = 'en',
}: {
  event: BackgroundTaskEvent
  locale?: DesktopLocale
}) {
  const [open, setOpen] = useState(false)
  const description = event.summary || event.reason || event.task_id || null
  const hasDetails = Boolean(event.summary || event.reason || event.result_ref || event.task_id)

  return (
    <BackgroundTaskNoticeRow
      label={t(locale, 'backgroundTaskResult')}
      description={description}
      stateLabel={t(locale, 'backgroundTaskDelivered')}
      expanded={hasDetails ? open : undefined}
      onClick={hasDetails ? () => setOpen((v) => !v) : undefined}
    >
      {open && hasDetails && (
        <div className="mb-1.5 ml-6 mt-1 space-y-1.5 rounded-md border border-border/70 bg-sunken p-2.5 text-xs">
          {event.task_id && (
            <div className="font-mono text-[11px] text-muted-foreground">
              {event.task_kind ? `${event.task_kind} · ` : ''}
              {event.task_id}
            </div>
          )}
          {event.summary && (
            <div className="whitespace-pre-wrap break-words text-foreground">{event.summary}</div>
          )}
          {event.reason && event.reason !== event.summary && (
            <div className="text-[11px] text-muted-foreground">{event.reason}</div>
          )}
          {event.result_ref && (
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {event.result_ref}
            </div>
          )}
        </div>
      )}
    </BackgroundTaskNoticeRow>
  )
}

function formatToolGroupSummary(
  locale: DesktopLocale,
  total: number,
  completed: number,
  pending: number,
): string {
  const base =
    locale === 'zh' ? `${total} 次工具调用` : `${total} ${total === 1 ? 'tool call' : 'tool calls'}`
  if (pending > 0) {
    return locale === 'zh'
      ? `${base} · 执行中 ${completed}/${total}`
      : `${base} · ${completed}/${total} running`
  }
  if (completed > 0) {
    return locale === 'zh' ? `${base} · 已完成 ${completed}` : `${base} · ${completed} done`
  }
  return base
}

function DesktopToolCallItem({
  name,
  args,
  result,
  running,
  locale = 'en',
}: {
  name: string
  args: Record<string, unknown> | string
  result?: ToolResultMessage
  running?: boolean
  locale?: DesktopLocale
}) {
  const [open, setOpen] = useState(false)
  const formattedArgs =
    typeof args === 'string'
      ? args
      : Object.keys(args).length > 0
        ? JSON.stringify(args, null, 2)
        : ''
  const resultText = result ? getToolResultPreviewContent(result) : ''
  const isError = Boolean(result?.is_error)
  const hasDetails = Boolean(formattedArgs || resultText)
  const displayName = humanizeToolName(name) || name
  const summary =
    typeof args === 'string'
      ? getStreamingToolParamSummary(name, args) || null
      : getToolParamSummary(name, args) || null
  const status = running ? 'pending' : isError ? 'error' : result ? 'success' : 'idle'
  const ToolIcon = getToolIcon(name)

  return (
    <ToolCallRow
      icon={<ToolIcon className="size-3.5 shrink-0 opacity-70" />}
      displayName={displayName}
      summary={summary}
      status={status}
      tooltip={summary ? `${displayName} — ${summary}` : displayName}
      interactive={hasDetails}
      expanded={hasDetails ? open : undefined}
      onClick={hasDetails ? () => setOpen((v) => !v) : undefined}
    >
      {open && hasDetails && (
        <div className="mb-1.5 ml-6 mt-1 space-y-2 rounded-md border border-border/70 bg-sunken p-2.5">
          {formattedArgs && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {te(locale, 'toolInput')}
              </div>
              <pre className="max-h-40 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                {formattedArgs}
              </pre>
            </div>
          )}
          {resultText && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {isError ? te(locale, 'toolError') : te(locale, 'toolOutput')}
              </div>
              <pre className="max-h-56 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-foreground whitespace-pre-wrap break-words">
                {resultText.length > 6000
                  ? `${resultText.slice(0, 6000)}\n…(${te(locale, 'toolOutputTruncated')})`
                  : resultText}
              </pre>
            </div>
          )}
        </div>
      )}
    </ToolCallRow>
  )
}

function DesktopToolCallGroup({
  blocks,
  toolResultsById,
  isStreaming,
  locale = 'en',
}: {
  blocks: DesktopActivityBlock[]
  toolResultsById: Map<string, ToolResultMessage>
  isStreaming: boolean
  locale?: DesktopLocale
}) {
  const visibleToolCount = blocks.filter(
    (b) => b.type === 'tool_call' || b.type === 'tool_call_streaming',
  ).length
  const hasThinking = blocks.some(
    (b) => b.type === 'thinking' && (b.thinking.trim() || isStreaming),
  )
  const completedCount = blocks.filter(
    (b) => b.type === 'tool_call' && toolResultsById.has(b.id),
  ).length
  const pendingCount = isStreaming
    ? blocks.filter((b) => {
        if (b.type === 'tool_call_streaming') return true
        if (b.type === 'tool_call') return !toolResultsById.has(b.id)
        return false
      }).length
    : 0

  const collapsible = visibleToolCount >= 2 || (visibleToolCount >= 1 && hasThinking)
  const summaryLabel = formatToolGroupSummary(
    locale,
    visibleToolCount,
    completedCount,
    pendingCount,
  )

  return (
    <ToolCallGroupShell
      collapsible={collapsible}
      isStreaming={isStreaming}
      summaryLabel={summaryLabel}
    >
      {blocks.map((block, idx) => {
        if (block.type === 'thinking') {
          if (!block.thinking.trim() && !isStreaming) return null
          return (
            <ThinkingBlock
              key={`think-${idx}`}
              thinking={block.thinking}
              isStreaming={isStreaming && idx === blocks.length - 1}
              durationMs={block.duration_ms}
              labels={{
                thinking: t(locale, 'thinking'),
                thought: t(locale, 'thought'),
              }}
            />
          )
        }
        if (block.type === 'tool_call') {
          const result = toolResultsById.get(block.id)
          return (
            <DesktopToolCallItem
              key={`tool-${block.id || idx}`}
              name={block.name}
              args={block.arguments}
              result={result}
              running={isStreaming && !result}
              locale={locale}
            />
          )
        }
        return (
          <DesktopToolCallItem
            key={`tool-stream-${block.tool_call_id || idx}`}
            name={block.name}
            args={block.args_text}
            running={isStreaming}
            locale={locale}
          />
        )
      })}
    </ToolCallGroupShell>
  )
}

function AssistantBlocks({
  blocks,
  toolResultsById,
  isStreaming,
  onOpenExternalUrl,
  onOpenArtifact,
  workspaceId,
  conversationId,
  baseUrl,
  apiClient,
  locale = 'en',
}: {
  blocks: ContentBlock[]
  toolResultsById: Map<string, ToolResultMessage>
  isStreaming: boolean
  onOpenExternalUrl: (url: string) => void
  onOpenArtifact?: (artifactId: string) => void
  workspaceId?: string | null
  conversationId?: string | null
  baseUrl?: string
  apiClient?: ApiClient | null
  locale?: DesktopLocale
}) {
  const pieces = useMemo(() => foldDesktopToolActivity(blocks), [blocks])
  if (pieces.length === 0) return null

  return (
    <div className="space-y-2">
      {pieces.map((piece, idx) => {
        const isLastPiece = idx === pieces.length - 1
        if (piece.kind === 'activity') {
          return (
            <DesktopToolCallGroup
              key={`activity-${idx}`}
              blocks={piece.blocks}
              toolResultsById={toolResultsById}
              isStreaming={isStreaming && isLastPiece}
              locale={locale}
            />
          )
        }
        const block = piece.block
        if (block.type === 'tool_call' && isRichToolCard(block.name)) {
          const result = toolResultsById.get(block.id)
          return (
            <RichToolCard
              key={`rich-${block.id || idx}`}
              name={block.name}
              args={block.arguments}
              result={result}
              running={isStreaming && !result}
              workspaceId={workspaceId}
              conversationId={conversationId}
              baseUrl={baseUrl}
              apiClient={apiClient}
              locale={locale}
              onOpenArtifact={onOpenArtifact}
              onOpenExternalUrl={onOpenExternalUrl}
            />
          )
        }
        if (block.type === 'tool_call_streaming' && isRichToolCard(block.name)) {
          return (
            <RichToolCard
              key={`rich-stream-${block.tool_call_id || idx}`}
              name={block.name}
              args={block.args_text}
              running={isStreaming}
              workspaceId={workspaceId}
              conversationId={conversationId}
              baseUrl={baseUrl}
              apiClient={apiClient}
              locale={locale}
              onOpenArtifact={onOpenArtifact}
              onOpenExternalUrl={onOpenExternalUrl}
            />
          )
        }
        if (block.type === 'thinking') {
          if (!block.thinking.trim() && !isStreaming) return null
          return (
            <ThinkingBlock
              key={`think-${idx}`}
              thinking={block.thinking}
              isStreaming={isStreaming && isLastPiece}
              durationMs={block.duration_ms}
              labels={{
                thinking: t(locale, 'thinking'),
                thought: t(locale, 'thought'),
              }}
            />
          )
        }
        if (block.type === 'text' && block.text.trim().length > 0) {
          return (
            <MarkdownContent
              key={`text-${idx}`}
              content={block.text}
              onOpenExternal={onOpenExternalUrl}
              baseUrl={baseUrl}
              apiClient={apiClient}
            />
          )
        }
        return null
      })}
    </div>
  )
}

function ConversationSkeleton({ locale = 'en' }: { locale?: DesktopLocale }) {
  return (
    <div
      data-testid="conversation-loading"
      className={`${CHAT_COLUMN_CLASS} space-y-5 py-4`}
      aria-busy="true"
      aria-label="Loading conversation"
    >
      <div className="flex items-center justify-center gap-2 pb-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin text-primary" />
        <span>{t(locale, 'loadingConversation')}</span>
      </div>
      <div className="flex justify-end">
        <div className="h-10 w-52 animate-pulse rounded-lg bg-muted" />
      </div>
      <div className="flex justify-start">
        <div className="w-[72%] space-y-2 rounded-lg border border-border bg-card p-4">
          <div className="h-3.5 w-3/4 animate-pulse rounded bg-muted" />
          <div className="h-3.5 w-full animate-pulse rounded bg-muted" />
          <div className="h-3.5 w-2/3 animate-pulse rounded bg-muted" />
        </div>
      </div>
      <div className="flex justify-end">
        <div className="h-9 w-40 animate-pulse rounded-lg bg-muted" />
      </div>
      <div className="flex justify-start">
        <div className="w-[64%] space-y-2 rounded-lg border border-border bg-card p-4">
          <div className="h-3.5 w-5/6 animate-pulse rounded bg-muted" />
          <div className="h-3.5 w-1/2 animate-pulse rounded bg-muted" />
        </div>
      </div>
    </div>
  )
}

export function ChatWorkbench({
  workspaceId,
  conversationId,
  title,
  messages,
  loadingMessages,
  hasOlderMessages,
  loadingOlderMessages,
  onLoadEarlier,
  isStreaming,
  statusPhase,
  pendingHitl,
  onSubmitAskUser,
  onSubmitSandboxConfirm,
  todos = [],
  usageSummary = null,
  modelPresets = [],
  selectedModelKey = null,
  onSelectModelKey,
  thinkingLevel = 'default',
  onChangeThinkingLevel,
  slashCommands = [],
  pendingAttachments = [],
  onAttachFiles,
  onRemoveAttachment,
  baseUrl,
  apiClient,
  locale = 'en',
  error,
  executionTarget,
  onChangeExecutionTarget,
  approvalMode,
  onChangeApprovalMode,
  hasLocalDevice,
  platform,
  rightPanelOpen,
  onToggleRightPanel,
  activeCloudSandboxTab = null,
  onOpenCloudSandboxTab,
  onSend,
  onSteer,
  onCancelSteer,
  onRetrySteer,
  pendingSteers = [],
  retryBanner = null,
  failoverBanners = [],
  onDismissFailover,
  streamDisconnected = false,
  streamDisconnectedMessage = null,
  onRetryConnection,
  retryingConnection = false,
  onStop,
  onForkRun,
  onOpenArtifact,
  onOpenBackgroundTasks,
  backgroundTasksCount = 0,
  isGroupChat = false,
  authorizedRoots = [],
  authorizedTabs = [],
  externalMentionRef = null,
  onOpenExternalUrl,
}: ChatWorkbenchProps) {
  const [draft, setDraft] = useState('')
  const [slashMenuOpen, setSlashMenuOpen] = useState(false)
  const [slashOpenedByTyping, setSlashOpenedByTyping] = useState(false)
  const [slashSelectedIdx, setSlashSelectedIdx] = useState(0)
  const [atMentionMatch, setAtMentionMatch] = useState<{
    start: number
    end: number
    query: string
  } | null>(null)
  const [atSelectedIdx, setAtSelectedIdx] = useState(0)
  const [contextRefs, setContextRefs] = useState<ContextReference[]>([])
  const [skillChips, setSkillChips] = useState<SelectedSkillChip[]>([])
  const [shareOpen, setShareOpen] = useState(false)
  const [groupParticipants, setGroupParticipants] = useState<
    import('@cubeplex/core').ConversationParticipant[]
  >([])
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const prevIsStreamingRef = useRef(isStreaming)
  const pendingAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null)
  const lastScrolledConvRef = useRef<string | null>(null)
  const prevMsgCountRef = useRef(0)

  const turns = useMemo(() => buildTurnNavItems(messages), [messages])
  const turnIdByMessage = useMemo(() => indexTurnMessages(turns), [turns])
  const toolResultsById = useMemo(() => {
    const map = new Map<string, ToolResultMessage>()
    for (const msg of messages) {
      if (msg.role === 'tool_result' && msg.tool_call_id) {
        map.set(msg.tool_call_id, msg)
      }
    }
    return map
  }, [messages])

  const displayRows = useMemo(
    () =>
      groupDesktopMessages(messages).filter((row) => {
        if (row.kind === 'compaction' || row.kind === 'background-task') return true
        if (row.kind === 'user') {
          return (
            Boolean(getTextContent(row.message).trim()) ||
            Boolean(
              row.message.metadata?.attachments && row.message.metadata.attachments.length > 0,
            )
          )
        }
        if (isStreaming) return true
        return (
          row.merged.content.some(
            (b) =>
              (b.type === 'text' && b.text.trim().length > 0) ||
              (b.type === 'thinking' && b.thinking.trim().length > 0) ||
              b.type === 'tool_call' ||
              b.type === 'tool_call_streaming',
          ) || row.citations.length > 0
        )
      }),
    [messages, isStreaming],
  )

  const lastAssistantIdx = useMemo(() => {
    for (let i = displayRows.length - 1; i >= 0; i--) {
      if (displayRows[i].kind === 'assistant-turn') return i
    }
    return -1
  }, [displayRows])

  const scrollToBottom = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    scroller.scrollTop = scroller.scrollHeight
    lastScrollTopRef.current = scroller.scrollTop
  }, [])

  const triggerLoadEarlier = useCallback(() => {
    if (!hasOlderMessages || loadingOlderMessages || loadingMessages) return
    const scroller = scrollerRef.current
    if (scroller) {
      pendingAnchorRef.current = {
        prevScrollHeight: scroller.scrollHeight,
        prevScrollTop: scroller.scrollTop,
      }
      stickToBottomRef.current = false
    }
    onLoadEarlier()
  }, [hasOlderMessages, loadingOlderMessages, loadingMessages, onLoadEarlier])

  // Preserve scroll position after prepending an older history window.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const anchor = pendingAnchorRef.current
    if (!scroller || !anchor) return
    if (messages.length > prevMsgCountRef.current) {
      const delta = scroller.scrollHeight - anchor.prevScrollHeight
      scroller.scrollTop = anchor.prevScrollTop + delta
      lastScrollTopRef.current = scroller.scrollTop
      pendingAnchorRef.current = null
    } else if (!loadingOlderMessages) {
      pendingAnchorRef.current = null
    }
  }, [messages, loadingOlderMessages])

  // Track message count for prepend detection.
  useEffect(() => {
    prevMsgCountRef.current = messages.length
  }, [messages.length])

  // Scroll to bottom when a newly selected conversation finishes loading.
  useLayoutEffect(() => {
    if (loadingMessages) {
      lastScrolledConvRef.current = null
      pendingAnchorRef.current = null
      stickToBottomRef.current = true
      return
    }
    if (!conversationId || lastScrolledConvRef.current === conversationId) return
    if (scrollerRef.current) {
      stickToBottomRef.current = true
      scrollToBottom()
      lastScrolledConvRef.current = conversationId
    }
  }, [conversationId, loadingMessages, messages.length, scrollToBottom])

  // Pin to bottom on follow-up start and keep following new content while pinned.
  // Checking stickToBottomRef (tracked on user scroll) instead of measuring
  // post-render distanceFromBottom ensures a tall follow-up message or large
  // streaming chunk never pushes the scroller past the threshold before scrolling.
  useLayoutEffect(() => {
    const startedStreaming = !prevIsStreamingRef.current && isStreaming
    prevIsStreamingRef.current = isStreaming
    if (startedStreaming) {
      stickToBottomRef.current = true
    }
    if (pendingAnchorRef.current) return
    if (stickToBottomRef.current) {
      scrollToBottom()
    }
  }, [messages, isStreaming, pendingHitl, error, statusPhase, scrollToBottom])

  // Keep pinned when inner content resizes asynchronously (images, code blocks,
  // markdown/mermaid renders, tool cards expanding).
  useEffect(() => {
    if (loadingMessages) return
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    let rafId: number | null = null
    const ro = new ResizeObserver(() => {
      if (!stickToBottomRef.current || pendingAnchorRef.current) return
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        if (!stickToBottomRef.current || pendingAnchorRef.current) return
        scrollToBottom()
      })
    })
    ro.observe(content)
    return () => {
      ro.disconnect()
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [loadingMessages, scrollToBottom])

  const handleScroll = () => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const nextScrollTop = scroller.scrollTop
    const distanceFromBottom = scroller.scrollHeight - nextScrollTop - scroller.clientHeight
    if (distanceFromBottom < 80) {
      stickToBottomRef.current = true
    } else if (nextScrollTop < lastScrollTopRef.current) {
      stickToBottomRef.current = false
    }
    lastScrollTopRef.current = nextScrollTop
    if (nextScrollTop < 120 && hasOlderMessages && !loadingOlderMessages && !loadingMessages) {
      triggerLoadEarlier()
    }
  }

  const handleJumpToTurn = useCallback((turn: TurnNavItem) => {
    const scroller = scrollerRef.current
    if (!scroller) return
    stickToBottomRef.current = false
    const nodes = scroller.querySelectorAll<HTMLElement>(`[data-turn-id="${turn.id}"]`)
    if (nodes.length === 0) return
    const firstRect = nodes[0].getBoundingClientRect()
    const lastRect = nodes[nodes.length - 1].getBoundingClientRect()
    const viewRect = scroller.getBoundingClientRect()
    const delta = scrollDeltaForTurn({
      firstTop: firstRect.top,
      lastBottom: lastRect.bottom,
      viewTop: viewRect.top,
      viewHeight: viewRect.height,
    })
    scroller.scrollTo({
      top: Math.max(0, scroller.scrollTop + delta),
      behavior: 'smooth',
    })
  }, [])

  useEffect(() => {
    setDraft('')
    setSlashMenuOpen(false)
    setSlashOpenedByTyping(false)
    setSlashSelectedIdx(0)
    setAtMentionMatch(null)
    setAtSelectedIdx(0)
    setContextRefs([])
    setSkillChips([])
  }, [conversationId])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [draft])

  const promptCards: PromptCardItem[] = useMemo(
    () => [
      {
        id: 'document',
        icon: <FileText className="size-4" strokeWidth={1.75} />,
        title: t(locale, 'promptDocTitle'),
        description: t(locale, 'promptDocDesc'),
        prompt: t(locale, 'promptDocText'),
      },
      {
        id: 'analyze',
        icon: <Table2 className="size-4" strokeWidth={1.75} />,
        title: t(locale, 'promptAnalyzeTitle'),
        description: t(locale, 'promptAnalyzeDesc'),
        prompt: t(locale, 'promptAnalyzeText'),
      },
      {
        id: 'automate',
        icon: <Workflow className="size-4" strokeWidth={1.75} />,
        title: t(locale, 'promptAutomateTitle'),
        description: t(locale, 'promptAutomateDesc'),
        prompt: t(locale, 'promptAutomateText'),
      },
    ],
    [locale],
  )

  const filteredSlashItems = useMemo(() => {
    if (!slashMenuOpen) return []
    const query = draft.startsWith('/') ? draft.split(/\s/)[0] : ''
    return filterSlashCommands(slashCommands, query)
  }, [slashMenuOpen, draft, slashCommands])

  const [localFileCandidates, setLocalFileCandidates] = useState<
    Array<{ path: string; relativePath: string; rootLabel: string; name: string }>
  >([])

  useEffect(() => {
    if (!externalMentionRef) return
    setContextRefs((prev) =>
      prev.some((r) => r.id === externalMentionRef.ref.id)
        ? prev
        : [...prev, externalMentionRef.ref],
    )
    textareaRef.current?.focus()
  }, [externalMentionRef])

  useEffect(() => {
    if (!atMentionMatch || executionTarget !== 'desktop_device') {
      setLocalFileCandidates([])
      return
    }
    const searchFn = window.cubeplexDesktop?.localFiles?.search
    if (!searchFn) {
      setLocalFileCandidates([])
      return
    }
    let active = true
    const timer = setTimeout(() => {
      void searchFn(atMentionMatch.query, 15)
        .then((results) => {
          if (active) setLocalFileCandidates(results)
        })
        .catch(() => {
          if (active) setLocalFileCandidates([])
        })
    }, 120)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [atMentionMatch, executionTarget])

  const filteredContextItems = useMemo(() => {
    if (!atMentionMatch) return []
    return filterContextCandidates(
      authorizedRoots,
      authorizedTabs,
      atMentionMatch.query,
      localFileCandidates,
    )
  }, [atMentionMatch, authorizedRoots, authorizedTabs, localFileCandidates])

  const handleSelectContextRef = useCallback(
    (item: ContextReference) => {
      setContextRefs((prev) => (prev.some((r) => r.id === item.id) ? prev : [...prev, item]))
      if (atMentionMatch) {
        setDraft(
          (prev) => `${prev.slice(0, atMentionMatch.start)}${prev.slice(atMentionMatch.end)}`,
        )
      }
      setAtMentionMatch(null)
      setAtSelectedIdx(0)
      textareaRef.current?.focus()
    },
    [atMentionMatch],
  )

  const handleSelectSlashItem = useCallback((item: SlashCommandItem) => {
    if (item.kind === 'skill') {
      setSkillChips((prev) =>
        prev.some((s) => s.id === item.id)
          ? prev
          : [...prev, { id: item.id, name: item.name, command: item.insertText.trim() }],
      )
      setDraft((prev) => (prev.startsWith('/') && !/\s/.test(prev) ? '' : prev))
    } else {
      setDraft((prev) => {
        if (prev.startsWith('/') && !/\s/.test(prev)) {
          return item.insertText
        }
        if (!prev.trim()) return item.insertText
        return `${prev}${prev.endsWith(' ') ? '' : ' '}${item.insertText}`
      })
    }
    setSlashMenuOpen(false)
    setSlashOpenedByTyping(false)
    setSlashSelectedIdx(0)
    textareaRef.current?.focus()
  }, [])

  const convIdRef = useRef<string | null>(conversationId)
  useEffect(() => {
    convIdRef.current = conversationId
  }, [conversationId])

  const hasUploadingAttachments = pendingAttachments.some((a) => a.status === 'uploading')
  const hasReadyAttachments = pendingAttachments.some((a) => a.status === 'ready')
  const hitlBlocked = Boolean(pendingHitl)
  const canSteer =
    isStreaming &&
    Boolean(onSteer) &&
    (Boolean(draft.trim()) || contextRefs.length > 0 || skillChips.length > 0)

  const submit = async () => {
    const trimmed = draft.trim()
    if (canSteer && onSteer) {
      const payload = buildMessageWithContext(trimmed, contextRefs, skillChips)
      setDraft('')
      setContextRefs([])
      setSkillChips([])
      setSlashMenuOpen(false)
      setAtMentionMatch(null)
      stickToBottomRef.current = true
      scrollToBottom()
      await onSteer(payload).catch(() => false)
      return
    }
    if (
      (!trimmed && !hasReadyAttachments && contextRefs.length === 0 && skillChips.length === 0) ||
      isStreaming ||
      hasUploadingAttachments ||
      hitlBlocked
    ) {
      return
    }
    const convAtSubmit = conversationId
    const payload = buildMessageWithContext(trimmed, contextRefs, skillChips)
    setSlashMenuOpen(false)
    setAtMentionMatch(null)
    setDraft('')
    setContextRefs([])
    setSkillChips([])
    stickToBottomRef.current = true
    scrollToBottom()
    const accepted = await onSend(payload).catch(() => false)
    if (!accepted && convIdRef.current === convAtSubmit) {
      setDraft(trimmed)
    }
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Minimal header aligned with spec */}
      <header className="drag-region flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-medium text-foreground">
            {title || t(locale, 'newConversation')}
          </h2>
          {isGroupChat && conversationId && (
            <div className="no-drag">
              <DesktopMemberStrip
                conversationId={conversationId}
                apiClient={apiClient}
                baseUrl={baseUrl}
                locale={locale}
                onParticipantsLoaded={setGroupParticipants}
              />
            </div>
          )}
        </div>
        <div className="no-drag flex items-center gap-1">
          {conversationId && (
            <button
              type="button"
              onClick={() => setShareOpen(true)}
              aria-label={te(locale, 'shareConversation')}
              title={te(locale, 'shareConversation')}
              className="grid size-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Share2 className="size-3.5" />
            </button>
          )}
          {onOpenBackgroundTasks && (
            <button
              type="button"
              onClick={onOpenBackgroundTasks}
              aria-label={te(locale, 'backgroundTasks')}
              title={te(locale, 'backgroundTasks')}
              className="relative grid size-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ListChecks className="size-4" />
              {backgroundTasksCount > 0 && (
                <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 font-mono text-[9px] font-medium text-primary-foreground">
                  {backgroundTasksCount}
                </span>
              )}
            </button>
          )}
          {onOpenCloudSandboxTab && workspaceId && executionTarget === 'cloud_sandbox' && (
            <>
              <div className="flex items-center gap-0.5">
                {(
                  [
                    {
                      tab: 'files',
                      Icon: FolderOpen,
                      label: locale === 'zh' ? '云端文件' : 'Cloud Files',
                    },
                    {
                      tab: 'browser',
                      Icon: Globe,
                      label: locale === 'zh' ? '云端浏览器' : 'Cloud Browser',
                    },
                    {
                      tab: 'terminal',
                      Icon: TerminalSquare,
                      label: locale === 'zh' ? '云端终端' : 'Cloud Terminal',
                    },
                  ] as const
                ).map(({ tab, Icon, label }) => {
                  const isActive = rightPanelOpen && activeCloudSandboxTab === tab
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => onOpenCloudSandboxTab(tab)}
                      aria-label={label}
                      title={label}
                      className={`grid size-7 place-items-center rounded-md border transition-colors ${
                        isActive
                          ? 'border-border bg-muted text-foreground'
                          : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      <Icon className="size-3.5" />
                    </button>
                  )
                })}
              </div>
              <div className="mx-0.5 h-4 w-px bg-border/80" />
            </>
          )}
          <button
            type="button"
            onClick={onToggleRightPanel}
            aria-label={te(locale, 'toggleWorkspacePanel')}
            className={`grid size-7 place-items-center rounded-md border transition-colors ${
              rightPanelOpen
                ? 'border-border bg-muted text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            <PanelRight className="size-4" />
          </button>
        </div>
      </header>

      {/* Message stream + left-edge TurnNavRail */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {!loadingMessages && turns.length > 0 && (
          <TurnNavRail
            turns={turns}
            onJump={handleJumpToTurn}
            hasOlder={hasOlderMessages}
            loadingOlder={loadingOlderMessages}
            onLoadEarlier={triggerLoadEarlier}
          />
        )}

        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-6 py-6 md:pl-12"
        >
          {loadingMessages ? (
            <ConversationSkeleton locale={locale} />
          ) : (
            <div
              ref={contentRef}
              className={`${CHAT_COLUMN_CLASS} ${
                displayRows.length === 0 ? 'flex min-h-full flex-col justify-center' : 'space-y-6'
              }`}
            >
              {/* Earlier messages indicator / button */}
              {(hasOlderMessages || loadingOlderMessages) && (
                <div className="flex justify-center pb-1">
                  {loadingOlderMessages ? (
                    <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs text-muted-foreground">
                      <Loader2 className="size-3 animate-spin" />
                      <span>{t(locale, 'loadingEarlier')}</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={triggerLoadEarlier}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <ChevronUp className="size-3.5" />
                      <span>{t(locale, 'loadEarlier')}</span>
                    </button>
                  )}
                </div>
              )}

              {displayRows.length === 0 ? (
                <div className="flex flex-col items-center py-8 text-center">
                  <p className="text-xl font-medium tracking-tight text-foreground">
                    {t(locale, 'readyPrompt')}
                  </p>
                  <p className="mt-1.5 mb-6 text-xs text-muted-foreground">
                    {t(locale, platform === 'windows' ? 'readySubtitleWin' : 'readySubtitleMac')}
                  </p>
                  <PromptCardGrid
                    items={promptCards}
                    onSelect={(prompt) => {
                      setDraft(prompt)
                      textareaRef.current?.focus()
                    }}
                  />
                </div>
              ) : (
                displayRows.map((row, idx) => {
                  const isLast = idx === displayRows.length - 1
                  if (row.kind === 'compaction') {
                    return (
                      <CompactionMarker key={row.message.id || `compact-${idx}`} locale={locale} />
                    )
                  }
                  if (row.kind === 'background-task') {
                    return (
                      <DesktopBackgroundTaskNotice
                        key={row.message.id || `bg-${idx}`}
                        event={row.event}
                        locale={locale}
                      />
                    )
                  }
                  if (row.kind === 'user') {
                    const msg = row.message
                    const msgText = getTextContent(msg)
                    return (
                      <div key={msg.id || `msg-${idx}`} className="space-y-1">
                        {isGroupChat && msg.metadata?.sender_display_name && (
                          <div className="flex justify-end">
                            <DesktopSenderBadge
                              displayName={msg.metadata.sender_display_name}
                              userId={msg.metadata.sender_user_id}
                              participant={groupParticipants.find(
                                (p) =>
                                  msg.metadata?.sender_user_id &&
                                  p.user_id === msg.metadata.sender_user_id,
                              )}
                              baseUrl={baseUrl}
                              apiClient={apiClient}
                              locale={locale}
                            />
                          </div>
                        )}
                        <UserMessageBubble
                          dataTurnId={turnIdByMessage.get(msg.id)}
                          attachments={
                            <MessageAttachments
                              attachments={msg.metadata?.attachments}
                              baseUrl={baseUrl}
                              apiClient={apiClient}
                              onOpenExternalUrl={onOpenExternalUrl}
                            />
                          }
                          meta={
                            <MessageActionBar
                              text={msgText}
                              timestamp={msg.timestamp}
                              locale={locale}
                            />
                          }
                        >
                          {msgText && (
                            <MarkdownContent
                              content={msgText}
                              onOpenExternal={onOpenExternalUrl}
                              baseUrl={baseUrl}
                              apiClient={apiClient}
                            />
                          )}
                        </UserMessageBubble>
                      </div>
                    )
                  }

                  const msg = row.merged
                  const turnId =
                    row.messages
                      .map((m) => turnIdByMessage.get(m.id))
                      .find((id): id is string => Boolean(id)) ?? undefined
                  const isLastAssistant = idx === lastAssistantIdx
                  const isAssistantStreaming = isStreaming && isLast
                  const hasVisibleAssistantBlock =
                    msg.content.some(
                      (b) =>
                        (b.type === 'text' && b.text.trim().length > 0) ||
                        (b.type === 'thinking' && b.thinking.trim().length > 0) ||
                        b.type === 'tool_call' ||
                        b.type === 'tool_call_streaming',
                    ) || row.citations.length > 0

                  return (
                    <AssistantMessageContainer
                      key={row.id || `turn-${idx}`}
                      dataTurnId={turnId}
                      showContent={hasVisibleAssistantBlock}
                      meta={
                        !isAssistantStreaming ? (
                          <MessageActionBar
                            text={row.copyText}
                            timestamp={msg.timestamp}
                            modelId={msg.model_id}
                            contextTokens={
                              isLastAssistant
                                ? (usageSummary?.context_tokens ??
                                  (usageSummary?.turn
                                    ? usageSummary.turn.input_tokens +
                                      usageSummary.turn.output_tokens
                                    : null))
                                : null
                            }
                            contextWindow={
                              isLastAssistant ? (usageSummary?.context_window ?? null) : null
                            }
                            runId={msg.run_id}
                            workspaceId={workspaceId}
                            conversationId={conversationId}
                            apiClient={apiClient}
                            baseUrl={baseUrl}
                            showMemory={isLastAssistant}
                            onForkRun={onForkRun}
                            onOpenExternalUrl={onOpenExternalUrl}
                            locale={locale}
                            extra={
                              isLastAssistant ? (
                                <TokenUsageBar usage={usageSummary} locale={locale} />
                              ) : undefined
                            }
                          />
                        ) : undefined
                      }
                      streamingIndicator={
                        isAssistantStreaming ? (
                          <StreamingDots
                            statusText={
                              statusPhase === 'sandbox_creating'
                                ? t(locale, 'startingSandbox')
                                : statusPhase === 'sandbox_failed'
                                  ? t(locale, 'sandboxFailed')
                                  : null
                            }
                            variant={statusPhase === 'sandbox_failed' ? 'error' : 'default'}
                          />
                        ) : undefined
                      }
                    >
                      <AssistantBlocks
                        blocks={msg.content}
                        toolResultsById={toolResultsById}
                        isStreaming={isAssistantStreaming}
                        onOpenExternalUrl={onOpenExternalUrl}
                        onOpenArtifact={onOpenArtifact}
                        workspaceId={workspaceId}
                        conversationId={conversationId}
                        baseUrl={baseUrl}
                        apiClient={apiClient}
                        locale={locale}
                      />
                      <CitationsBar
                        citations={row.citations}
                        onOpenExternalUrl={onOpenExternalUrl}
                      />
                    </AssistantMessageContainer>
                  )
                })
              )}

              {statusPhase === 'sandbox_creating' &&
                !(
                  isStreaming && displayRows[displayRows.length - 1]?.kind === 'assistant-turn'
                ) && <StreamingDots statusText={t(locale, 'startingSandbox')} />}

              {pendingHitl && onSubmitAskUser && onSubmitSandboxConfirm && (
                <HitlCard
                  key={pendingHitl.question_id}
                  hitl={pendingHitl}
                  locale={locale}
                  onSubmitAskUser={onSubmitAskUser}
                  onSubmitSandboxConfirm={onSubmitSandboxConfirm}
                />
              )}

              {error && (
                <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                  {error}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Composer with per-turn execution target switcher */}
      <div className="shrink-0 bg-background px-6 pb-3 pt-1">
        <div className={`${CHAT_COLUMN_CLASS} space-y-1.5`}>
          <RetryFailoverBanners
            retry={retryBanner}
            failovers={failoverBanners}
            onDismissFailover={onDismissFailover}
            disconnected={streamDisconnected}
            disconnectedMessage={streamDisconnectedMessage}
            onRetryConnection={onRetryConnection}
            retryingConnection={retryingConnection}
            locale={locale}
          />
          <PendingSteersBar
            items={pendingSteers}
            onRemove={onCancelSteer}
            onRetry={onRetrySteer}
            locale={locale}
          />
        </div>
        <TaskProgressStrip todos={todos} isRunning={isStreaming} />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0 && onAttachFiles) {
              onAttachFiles(files)
            }
            e.target.value = ''
          }}
        />
        <ComposerShell
          className={CHAT_COLUMN_CLASS}
          isDragging={isDraggingFiles}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault()
              setIsDraggingFiles(true)
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingFiles(false)
            }
          }}
          onDrop={(e) => {
            e.preventDefault()
            setIsDraggingFiles(false)
            const files = Array.from(e.dataTransfer?.files ?? [])
            if (files.length > 0 && onAttachFiles) {
              onAttachFiles(files)
            }
          }}
          overlays={
            <>
              {slashMenuOpen && filteredSlashItems.length > 0 && (
                <SlashCommandMenu
                  items={filteredSlashItems}
                  selectedIndex={Math.min(slashSelectedIdx, filteredSlashItems.length - 1)}
                  onSelect={handleSelectSlashItem}
                  onClose={() => setSlashMenuOpen(false)}
                  locale={locale}
                />
              )}
              {atMentionMatch && (
                <ContextReferenceMenu
                  items={filteredContextItems}
                  selectedIndex={Math.min(
                    atSelectedIdx,
                    Math.max(0, filteredContextItems.length - 1),
                  )}
                  onSelect={handleSelectContextRef}
                  onClose={() => setAtMentionMatch(null)}
                  locale={locale}
                />
              )}
            </>
          }
          header={
            <>
              <ComposerContextAndSkillChips
                contextRefs={contextRefs}
                skills={skillChips}
                onRemoveContextRef={(id) =>
                  setContextRefs((prev) => prev.filter((r) => r.id !== id))
                }
                onRemoveSkill={(id) => setSkillChips((prev) => prev.filter((s) => s.id !== id))}
                locale={locale}
                className="px-2.5 pb-1"
              />
              {onRemoveAttachment && (
                <AttachmentChips
                  items={pendingAttachments}
                  onRemove={onRemoveAttachment}
                  locale={locale}
                />
              )}
            </>
          }
          leftActions={
            <div className="flex flex-wrap items-center gap-1.5">
              <DesktopComposerAddMenu
                canAttach={Boolean(onAttachFiles)}
                canSkills={slashCommands.length > 0}
                attachLabel={t(locale, 'attachFiles')}
                skillsLabel={t(locale, 'skillsAndTools')}
                onAttach={() => fileInputRef.current?.click()}
                onSkills={() => {
                  setSlashMenuOpen((v) => !v)
                  setSlashOpenedByTyping(false)
                  setSlashSelectedIdx(0)
                }}
              />

              {/* Per-turn Execution Target Switcher (Desktop-specific) */}
              <div className="inline-flex h-7 items-center overflow-hidden rounded-md border border-border bg-muted/60 text-xs">
                <button
                  type="button"
                  aria-pressed={executionTarget === 'cloud_sandbox'}
                  onClick={() => onChangeExecutionTarget('cloud_sandbox')}
                  className={`inline-flex h-full items-center gap-1 px-2.5 transition-colors ${
                    executionTarget === 'cloud_sandbox'
                      ? 'bg-foreground font-medium text-background'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <Cloud className="size-3" />
                  <span>{te(locale, 'cloudShort')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={executionTarget === 'desktop_device'}
                  disabled={!hasLocalDevice}
                  onClick={() => onChangeExecutionTarget('desktop_device')}
                  title={
                    hasLocalDevice
                      ? te(locale, 'localBridgeTooltipReady')
                      : te(locale, 'localBridgeTooltipUnpaired')
                  }
                  className={`inline-flex h-full items-center gap-1 px-2.5 transition-colors disabled:opacity-40 ${
                    executionTarget === 'desktop_device'
                      ? 'bg-foreground font-medium text-background'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <Laptop className="size-3" />
                  <span>
                    {platform === 'windows' ? te(locale, 'thisPc') : te(locale, 'thisMac')}
                  </span>
                </button>
              </div>

              {executionTarget === 'desktop_device' && (
                <div className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs text-muted-foreground">
                  <Shield className="size-3 shrink-0" />
                  <select
                    aria-label={te(locale, 'approvalModeLabel')}
                    value={approvalMode}
                    onChange={(e) => onChangeApprovalMode(e.target.value as ApprovalMode)}
                    className="h-full cursor-pointer bg-transparent text-xs font-medium text-foreground outline-none"
                  >
                    <option value="ask">{te(locale, 'approvalModeAsk')}</option>
                    <option value="trust_session">{te(locale, 'approvalModeTrustSession')}</option>
                    <option value="full_auto">{te(locale, 'approvalModeFullAuto')}</option>
                  </select>
                </div>
              )}
            </div>
          }
          rightActions={
            <>
              {onSelectModelKey && onChangeThinkingLevel && (
                <ModelEffortPicker
                  presets={modelPresets}
                  selectedModelKey={selectedModelKey}
                  onSelectModelKey={onSelectModelKey}
                  thinkingLevel={thinkingLevel}
                  onChangeThinkingLevel={onChangeThinkingLevel}
                  locale={locale}
                />
              )}
              {isStreaming && !canSteer ? (
                <ComposerStopButton onClick={onStop} ariaLabel={t(locale, 'stop')} />
              ) : (
                <ComposerSendButton
                  onClick={() => void submit()}
                  disabled={
                    !canSteer &&
                    ((!draft.trim() &&
                      !hasReadyAttachments &&
                      contextRefs.length === 0 &&
                      skillChips.length === 0) ||
                      hasUploadingAttachments ||
                      hitlBlocked)
                  }
                  active={
                    canSteer ||
                    ((Boolean(draft.trim()) ||
                      hasReadyAttachments ||
                      contextRefs.length > 0 ||
                      skillChips.length > 0) &&
                      !hasUploadingAttachments &&
                      !hitlBlocked)
                  }
                  ariaLabel={t(locale, 'send')}
                />
              )}
            </>
          }
        >
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              const val = e.target.value
              const cursor = e.target.selectionStart ?? val.length
              setDraft(val)
              if (val.startsWith('/') && !/\s/.test(val)) {
                setSlashMenuOpen(true)
                setSlashOpenedByTyping(true)
                setSlashSelectedIdx(0)
                setAtMentionMatch(null)
              } else {
                if (slashMenuOpen && (!val.startsWith('/') || /\s/.test(val))) {
                  setSlashMenuOpen(false)
                  setSlashOpenedByTyping(false)
                }
                const atMatch = detectAtMentionQuery(val, cursor)
                setAtMentionMatch(atMatch)
                setAtSelectedIdx(0)
              }
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? [])
              if (files.length > 0 && onAttachFiles) {
                e.preventDefault()
                onAttachFiles(files)
              }
            }}
            onKeyDown={(e) => {
              if (atMentionMatch && filteredContextItems.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAtSelectedIdx((i) => (i + 1) % filteredContextItems.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAtSelectedIdx(
                    (i) => (i - 1 + filteredContextItems.length) % filteredContextItems.length,
                  )
                  return
                }
                if (
                  e.key === 'Tab' ||
                  (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing)
                ) {
                  e.preventDefault()
                  const chosen =
                    filteredContextItems[Math.min(atSelectedIdx, filteredContextItems.length - 1)]
                  if (chosen) handleSelectContextRef(chosen)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setAtMentionMatch(null)
                  return
                }
              }
              if (slashMenuOpen && filteredSlashItems.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSlashSelectedIdx((i) => (i + 1) % filteredSlashItems.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSlashSelectedIdx(
                    (i) => (i - 1 + filteredSlashItems.length) % filteredSlashItems.length,
                  )
                  return
                }
                if (
                  e.key === 'Tab' ||
                  (e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    slashOpenedByTyping)
                ) {
                  e.preventDefault()
                  const chosen =
                    filteredSlashItems[Math.min(slashSelectedIdx, filteredSlashItems.length - 1)]
                  if (chosen) handleSelectSlashItem(chosen)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setSlashMenuOpen(false)
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder={t(locale, 'composerPlaceholder')}
            className="min-h-7 max-h-[180px] w-full resize-none overflow-y-auto bg-transparent px-3.5 py-1 text-md leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60"
          />
        </ComposerShell>
      </div>

      <DesktopShareModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        conversationId={conversationId}
        conversationTitle={title}
        apiClient={apiClient ?? null}
        baseUrl={baseUrl}
        locale={locale}
      />
    </main>
  )
}
