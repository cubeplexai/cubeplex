import {
  getTextContent,
  type AssistantMessage,
  type BackgroundTaskEvent,
  type CitationData,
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
      const runId = msg.run_id ?? null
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

    flushAssistant()

    const isCompaction =
      msg.metadata?.synthetic_source === 'compaction' || msg.metadata?.kind === 'compaction'
    if (isCompaction) {
      rows.push({ kind: 'compaction', message: msg })
      continue
    }

    const bgEvent = backgroundResultFromMessage(msg)
    if (bgEvent) {
      rows.push({ kind: 'background-task', message: msg, event: bgEvent })
      continue
    }

    if (msg.metadata?.synthetic === true) {
      continue
    }

    rows.push({ kind: 'user', message: msg })
  }

  flushAssistant()
  return rows
}
