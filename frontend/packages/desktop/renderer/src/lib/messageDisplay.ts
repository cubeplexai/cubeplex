import {
  getTextContent,
  type AssistantMessage,
  type BackgroundTaskEvent,
  type CitationData,
  type ContentBlock,
  type Message,
  type UserMessage,
} from '@cubeplex/core'

const NOTICE_PREFIX = 'Background task result:\n'

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * Parse a delivered background-task checkpoint user row into a structured event
 * so Desktop renders it as a compact task-result chip instead of a user bubble.
 */
export function backgroundResultFromMessage(message: Message): BackgroundTaskEvent | null {
  if (message.role !== 'user') return null
  const text = getTextContent(message)
  const isTagged =
    message.metadata?.source === 'background_task' ||
    message.metadata?.synthetic_source === 'background_task'
  if (!isTagged && !text.startsWith(NOTICE_PREFIX)) return null

  const raw = text.startsWith(NOTICE_PREFIX) ? text.slice(NOTICE_PREFIX.length) : text
  let notice: Record<string, unknown> = {}
  if (raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') notice = parsed as Record<string, unknown>
    } catch {
      notice = {}
    }
  }

  const noticeId =
    stringField(message.metadata?.notice_id) ?? stringField(notice.notice_id) ?? message.id
  const fromNotice = notice.execution_generation
  const fromMeta = message.metadata?.execution_generation
  let generation = 0
  if (typeof fromNotice === 'number') generation = fromNotice
  else if (typeof fromMeta === 'number') generation = fromMeta
  const stamp =
    message.timestamp != null
      ? new Date(
          message.timestamp > 1e12 ? message.timestamp : message.timestamp * 1000,
        ).toISOString()
      : ''

  return {
    id: noticeId,
    task_id: stringField(notice.task_id) ?? '',
    task_kind: stringField(notice.task_kind) ?? '',
    execution_generation: generation,
    reason: stringField(notice.reason) ?? '',
    summary: stringField(notice.summary) ?? (raw.startsWith('{') ? '' : raw.trim()),
    result_ref: stringField(notice.result_ref),
    state: 'delivered',
    discard_reason: null,
    revision: 0,
    created_at: stamp,
    updated_at: stamp,
    delivered_at: stamp || null,
  }
}

export type DesktopDisplayRow =
  | { kind: 'user'; message: UserMessage }
  | { kind: 'compaction'; message: Message }
  | { kind: 'background-task'; message: UserMessage; event: BackgroundTaskEvent }
  | {
      kind: 'assistant-turn'
      id: string
      messages: AssistantMessage[]
      merged: AssistantMessage
      copyText: string
      citations: CitationData[]
      isRunAnchor: boolean
    }

function assistantTextForCopy(message: AssistantMessage): string {
  return message.content
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n')
}

function mergeAssistantTurn(messages: AssistantMessage[]): DesktopDisplayRow & {
  kind: 'assistant-turn'
} {
  const first = messages[0]
  const last = messages[messages.length - 1]
  const copyText = messages.map(assistantTextForCopy).filter(Boolean).join('\n\n')
  const citations: CitationData[] = []
  for (const m of messages) {
    if (m.metadata?.citations) {
      citations.push(...m.metadata.citations)
    }
  }
  const merged: AssistantMessage =
    messages.length === 1
      ? first
      : {
          ...last,
          content: messages.flatMap((m) => m.content),
          timestamp: first.timestamp ?? last.timestamp,
        }
  return {
    kind: 'assistant-turn',
    id: first.id,
    messages,
    merged,
    copyText,
    citations,
    isRunAnchor: true,
  }
}

/**
 * Fold consecutive assistant checkpoint messages belonging to the same turn
 * into a single display row (so hover actions & copy operate once per turn,
 * matching Web's MessageList), and route synthetic / background-task user rows
 * away from human user bubbles.
 */
export function groupDesktopMessages(messages: Message[]): DesktopDisplayRow[] {
  const rows: DesktopDisplayRow[] = []
  let pendingAssistant: AssistantMessage[] = []
  let pendingRunId: string | null = null

  const flushAssistant = () => {
    if (pendingAssistant.length === 0) return
    rows.push(mergeAssistantTurn(pendingAssistant))
    pendingAssistant = []
    pendingRunId = null
  }

  for (const msg of messages) {
    if (msg.role === 'tool_result') continue

    if (msg.role === 'assistant') {
      const runId = msg.run_id || null
      const sameTurn =
        pendingAssistant.length > 0 &&
        (pendingRunId !== null && runId !== null
          ? pendingRunId === runId
          : pendingRunId === null && runId === null)
      if (sameTurn) {
        pendingAssistant.push(msg)
      } else {
        flushAssistant()
        pendingAssistant = [msg]
        pendingRunId = runId
      }
      continue
    }

    const isCompaction =
      msg.metadata?.synthetic_source === 'compaction' || msg.metadata?.kind === 'compaction'
    if (isCompaction) {
      flushAssistant()
      rows.push({ kind: 'compaction', message: msg })
      continue
    }

    const bgEvent = backgroundResultFromMessage(msg)
    if (bgEvent) {
      flushAssistant()
      rows.push({ kind: 'background-task', message: msg, event: bgEvent })
      continue
    }

    // Invisible synthetic user rows (reminders, system hints) and empty user
    // rows never render in the transcript and must NOT split an active assistant
    // turn or its tool-call activity count.
    if (msg.metadata?.synthetic === true) {
      continue
    }
    const hasVisibleUserContent =
      Boolean(getTextContent(msg).trim()) ||
      Boolean(msg.metadata?.attachments && msg.metadata.attachments.length > 0)
    if (!hasVisibleUserContent) {
      continue
    }

    flushAssistant()
    rows.push({ kind: 'user', message: msg })
  }

  flushAssistant()

  // Match Web's `anchorByMessageId`: if one `run_id` was split across multiple
  // display rows (e.g. by a mid-run compaction or background-task notice), only
  // the last row of that run renders the hover meta bar and carries full copyText.
  const lastIndexByRunId = new Map<string, number>()
  const textByRunId = new Map<string, string[]>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row.kind !== 'assistant-turn') continue
    const runId = row.merged.run_id || null
    if (!runId) continue
    lastIndexByRunId.set(runId, i)
    if (row.copyText) {
      const parts = textByRunId.get(runId) ?? []
      parts.push(row.copyText)
      textByRunId.set(runId, parts)
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row.kind !== 'assistant-turn') continue
    const runId = row.merged.run_id || null
    if (!runId) continue
    const isAnchor = lastIndexByRunId.get(runId) === i
    row.isRunAnchor = isAnchor
    if (isAnchor) {
      row.copyText = (textByRunId.get(runId) ?? []).join('\n\n')
    }
  }

  return rows
}

type ThinkingBlockItem = Extract<ContentBlock, { type: 'thinking' }>
type ToolCallBlockItem = Extract<ContentBlock, { type: 'tool_call' }>
type StreamingToolBlockItem = Extract<ContentBlock, { type: 'tool_call_streaming' }>

export type DesktopActivityBlock = ThinkingBlockItem | ToolCallBlockItem | StreamingToolBlockItem

export type DesktopFoldPiece =
  { kind: 'activity'; blocks: DesktopActivityBlock[] } | { kind: 'block'; block: ContentBlock }

/**
 * Fold consecutive thinking + tool_call blocks into collapsible activity groups,
 * matching Web's `foldToolActivity`. `write_todos` is omitted because it lives
 * in `TaskProgressStrip`. Non-empty text blocks end the current activity group.
 */
export function foldDesktopToolActivity(blocks: ContentBlock[]): DesktopFoldPiece[] {
  const pieces: DesktopFoldPiece[] = []
  let pendingThinking: ThinkingBlockItem[] = []
  let activity: DesktopActivityBlock[] | null = null

  const hasTool = (list: DesktopActivityBlock[]) =>
    list.some((b) => b.type === 'tool_call' || b.type === 'tool_call_streaming')

  const flushThinking = () => {
    for (const b of pendingThinking) pieces.push({ kind: 'block', block: b })
    pendingThinking = []
  }

  const flushActivity = () => {
    if (!activity) return
    if (hasTool(activity)) {
      pieces.push({ kind: 'activity', blocks: activity })
    } else {
      for (const b of activity) {
        if (b.type === 'thinking') pieces.push({ kind: 'block', block: b })
      }
    }
    activity = null
  }

  for (const block of blocks) {
    if (block.type === 'thinking') {
      if (activity) activity.push(block)
      else pendingThinking.push(block)
      continue
    }

    if (block.type === 'text') {
      if (!block.text.trim()) continue
      flushActivity()
      flushThinking()
      pieces.push({ kind: 'block', block })
      continue
    }

    if (
      (block.type === 'tool_call' || block.type === 'tool_call_streaming') &&
      block.name === 'write_todos'
    ) {
      if (activity && pendingThinking.length > 0) {
        activity.push(...pendingThinking)
        pendingThinking = []
      }
      continue
    }

    if (block.type === 'tool_call' || block.type === 'tool_call_streaming') {
      if (!activity) {
        activity = [...pendingThinking]
        pendingThinking = []
      }
      activity.push(block)
      continue
    }

    flushActivity()
    flushThinking()
    pieces.push({ kind: 'block', block })
  }

  flushActivity()
  flushThinking()
  return pieces
}
