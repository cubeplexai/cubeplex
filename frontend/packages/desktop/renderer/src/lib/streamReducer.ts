import type {
  AgentEvent,
  Artifact,
  AssistantMessage,
  CitationData,
  ContentBlock,
  Message,
  PendingHitl,
  TodoItem,
  ToolResultMessage,
  UsageSummary,
} from '@cubeplex/core'

export interface StreamSideEffects {
  todos?: TodoItem[]
  usage?: UsageSummary
  pendingHitl?: PendingHitl | null
  clearPendingHitlQuestionId?: string
  artifact?: Artifact
  statusPhase?: string | null
  titleUpdated?: string
  error?: string
  done?: boolean
  paused?: boolean
}

export interface StreamReducerResult {
  messages: Message[]
  effects: StreamSideEffects
}

export function parseTodosFromArgs(args: Record<string, unknown> | undefined): TodoItem[] | null {
  if (!args || !Array.isArray(args.todos)) return null
  const out: TodoItem[] = []
  for (const item of args.todos) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const description =
      typeof raw.description === 'string'
        ? raw.description
        : typeof raw.content === 'string'
          ? raw.content
          : ''
    if (!description.trim()) continue
    const statusRaw = typeof raw.status === 'string' ? raw.status : 'pending'
    const status: TodoItem['status'] =
      statusRaw === 'in_progress' || statusRaw === 'blocked' || statusRaw === 'completed'
        ? statusRaw
        : 'pending'
    out.push({
      id: typeof raw.id === 'string' ? raw.id : null,
      description,
      status,
    })
  }
  return out
}

function extractUsageSummary(raw: unknown): UsageSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const candidate = (obj.usage ?? obj) as Partial<UsageSummary> | undefined
  if (candidate && typeof candidate.context_window === 'number' && candidate.context_window > 0) {
    return candidate as UsageSummary
  }
  return undefined
}

/**
 * Purely extracts side effects from an AgentEvent (independent of previous message list).
 * Safe to call synchronously outside React state updaters under React 19 batching / StrictMode.
 */
export function extractStreamEffects(event: AgentEvent, now = Date.now()): StreamSideEffects {
  const data = (event.data ?? {}) as Record<string, unknown>
  const runId = event.run_id ?? null

  if (event.type === 'tool_call') {
    const name = typeof data.name === 'string' ? data.name : ''
    const args =
      data.arguments && typeof data.arguments === 'object'
        ? (data.arguments as Record<string, unknown>)
        : {}
    const parsedTodos = name === 'write_todos' ? parseTodosFromArgs(args) : null
    return parsedTodos ? { todos: parsedTodos } : {}
  }

  if (event.type === 'tool_result') {
    const toolName =
      typeof data.tool_name === 'string'
        ? data.tool_name
        : typeof data.name === 'string'
          ? data.name
          : ''
    return toolName === 'ask_user' ? { pendingHitl: null } : {}
  }

  if (event.type === 'ask_user_request') {
    const questionId = typeof data.question_id === 'string' ? data.question_id : ''
    const hitl: PendingHitl = {
      run_id: runId ?? '',
      question_id: questionId,
      kind: 'ask_user',
      requested_at: event.timestamp || new Date(now).toISOString(),
      questions: (Array.isArray(data.questions) ? data.questions : []) as Extract<
        PendingHitl,
        { kind: 'ask_user' }
      >['questions'],
      actor_user_id: typeof data.actor_user_id === 'string' ? data.actor_user_id : null,
      actor_display_name:
        typeof data.actor_display_name === 'string' ? data.actor_display_name : null,
    }
    return { pendingHitl: hitl }
  }

  if (event.type === 'ask_user_resolved' || event.type === 'sandbox_confirm_resolved') {
    const questionId = typeof data.question_id === 'string' ? data.question_id : undefined
    return {
      pendingHitl: null,
      clearPendingHitlQuestionId: questionId,
    }
  }

  if (event.type === 'sandbox_confirm_request') {
    const hitl: PendingHitl = {
      run_id: runId ?? '',
      question_id: typeof data.question_id === 'string' ? data.question_id : '',
      kind: 'sandbox_confirm',
      requested_at: event.timestamp || new Date(now).toISOString(),
      tool_call_id: typeof data.tool_call_id === 'string' ? data.tool_call_id : '',
      command: typeof data.command === 'string' ? data.command : '',
      matched_pattern: typeof data.matched_pattern === 'string' ? data.matched_pattern : '',
      actor_user_id: typeof data.actor_user_id === 'string' ? data.actor_user_id : null,
      actor_display_name:
        typeof data.actor_display_name === 'string' ? data.actor_display_name : null,
    }
    return { pendingHitl: hitl }
  }

  if (event.type === 'usage') {
    const usage = extractUsageSummary(data)
    return usage ? { usage } : {}
  }

  if (event.type === 'artifact') {
    const artifact = data.artifact as Artifact | undefined
    return artifact ? { artifact } : {}
  }

  if (event.type === 'status') {
    const phase = typeof data.phase === 'string' ? data.phase : null
    return { statusPhase: phase }
  }

  if ((event.type as string) === 'title_updated') {
    const title = typeof data.title === 'string' ? data.title : undefined
    return title ? { titleUpdated: title } : {}
  }

  if (event.type === 'error') {
    const detail = typeof data.message === 'string' ? data.message : 'Streaming run failed'
    return { error: detail, pendingHitl: null }
  }

  if (event.type === 'done') {
    const usage = extractUsageSummary(data)
    const paused = Boolean(data.paused)
    return {
      done: true,
      paused,
      statusPhase: null,
      ...(!paused ? { pendingHitl: null } : {}),
      ...(usage ? { usage } : {}),
    }
  }

  return {}
}

function finalizeOpenThinking(blocks: ContentBlock[], now: number): ContentBlock[] {
  const last = blocks[blocks.length - 1]
  if (last && last.type === 'thinking' && last.started_at != null && last.duration_ms == null) {
    return [...blocks.slice(0, -1), { ...last, duration_ms: Math.max(0, now - last.started_at) }]
  }
  return blocks
}

function ensureAssistantMessage(
  messages: Message[],
  assistantId: string,
  now: number,
  runId?: string | null,
): { list: Message[]; index: number } {
  const idx = messages.findIndex((m) => m.id === assistantId)
  if (idx >= 0) return { list: messages, index: idx }
  const created: AssistantMessage = {
    id: assistantId,
    role: 'assistant',
    content: [],
    timestamp: Math.floor(now / 1000),
    run_id: runId ?? null,
  }
  return { list: [...messages, created], index: messages.length }
}

function updateAssistant(
  messages: Message[],
  assistantId: string,
  now: number,
  runId: string | null | undefined,
  updater: (msg: AssistantMessage) => AssistantMessage,
): Message[] {
  const { list, index } = ensureAssistantMessage(messages, assistantId, now, runId)
  const target = list[index]
  if (target.role !== 'assistant') return list
  const stamped = runId && !target.run_id ? { ...target, run_id: runId } : target
  const next = list.slice()
  next[index] = updater(stamped)
  return next
}

export function applyStreamEventToMessages(
  messages: Message[],
  assistantId: string,
  event: AgentEvent,
  now = Date.now(),
): Message[] {
  const data = (event.data ?? {}) as Record<string, unknown>
  const runId = event.run_id ?? null

  if (event.type === 'text_delta') {
    const chunk = typeof data.content === 'string' ? data.content : ''
    if (!chunk) return messages
    return updateAssistant(messages, assistantId, now, runId, (msg) => {
      const blocks = finalizeOpenThinking(msg.content, now)
      const last = blocks[blocks.length - 1]
      if (last && last.type === 'text') {
        return {
          ...msg,
          content: [...blocks.slice(0, -1), { type: 'text', text: last.text + chunk }],
        }
      }
      return { ...msg, content: [...blocks, { type: 'text', text: chunk }] }
    })
  }

  if (event.type === 'reasoning' || (event.type as string) === 'thinking_delta') {
    const chunk = typeof data.content === 'string' ? data.content : ''
    if (!chunk) return messages
    return updateAssistant(messages, assistantId, now, runId, (msg) => {
      const blocks = msg.content
      const last = blocks[blocks.length - 1]
      if (last && last.type === 'thinking') {
        return {
          ...msg,
          content: [...blocks.slice(0, -1), { ...last, thinking: last.thinking + chunk }],
        }
      }
      return {
        ...msg,
        content: [...blocks, { type: 'thinking', thinking: chunk, started_at: now }],
      }
    })
  }

  if (event.type === 'tool_call_delta') {
    const toolCallId = typeof data.tool_call_id === 'string' ? data.tool_call_id : null
    const name = typeof data.name === 'string' ? data.name : ''
    const argsDelta = typeof data.args_delta === 'string' ? data.args_delta : ''
    const idx = typeof data.index === 'number' ? data.index : 0
    return updateAssistant(messages, assistantId, now, runId, (msg) => {
      const blocks = finalizeOpenThinking(msg.content, now)
      const matchIndex = blocks.findIndex(
        (b) =>
          b.type === 'tool_call_streaming' &&
          ((toolCallId && b.tool_call_id === toolCallId) || (!toolCallId && b.index === idx)),
      )
      if (matchIndex >= 0) {
        const existing = blocks[matchIndex] as Extract<
          ContentBlock,
          { type: 'tool_call_streaming' }
        >
        const nextBlocks = blocks.slice()
        nextBlocks[matchIndex] = {
          ...existing,
          name: name || existing.name,
          args_text: existing.args_text + argsDelta,
        }
        return { ...msg, content: nextBlocks }
      }
      return {
        ...msg,
        content: [
          ...blocks,
          {
            type: 'tool_call_streaming',
            name: name || 'tool',
            args_text: argsDelta,
            tool_call_id: toolCallId,
            index: idx,
          },
        ],
      }
    })
  }

  if (event.type === 'tool_call') {
    const toolCallId =
      typeof data.tool_call_id === 'string' ? data.tool_call_id : `tc-${now}-${Math.random()}`
    const name = typeof data.name === 'string' ? data.name : 'tool'
    const args =
      data.arguments && typeof data.arguments === 'object'
        ? (data.arguments as Record<string, unknown>)
        : {}

    return updateAssistant(messages, assistantId, now, runId, (msg) => {
      const blocks = finalizeOpenThinking(msg.content, now)
      const streamIdx = blocks.findIndex(
        (b) =>
          (b.type === 'tool_call_streaming' &&
            (b.tool_call_id === toolCallId || (b.tool_call_id == null && b.name === name))) ||
          (b.type === 'tool_call' && b.id === toolCallId),
      )
      const toolBlock: ContentBlock = {
        type: 'tool_call',
        id: toolCallId,
        name,
        arguments: args,
      }
      if (streamIdx >= 0) {
        const nextBlocks = blocks.slice()
        nextBlocks[streamIdx] = toolBlock
        return { ...msg, content: nextBlocks }
      }
      return { ...msg, content: [...blocks, toolBlock] }
    })
  }

  if (event.type === 'tool_result') {
    const toolCallId = typeof data.tool_call_id === 'string' ? data.tool_call_id : ''
    const toolName =
      typeof data.tool_name === 'string'
        ? data.tool_name
        : typeof data.name === 'string'
          ? data.name
          : ''
    const content = typeof data.content === 'string' ? data.content : ''
    const isError = Boolean(data.is_error)
    const resultMsg: ToolResultMessage = {
      id: `local-tr-${toolCallId || now}`,
      role: 'tool_result',
      tool_call_id: toolCallId,
      tool_name: toolName,
      content: [{ type: 'text', text: content }],
      is_error: isError,
      details: data.details,
      timestamp: Math.floor(now / 1000),
      run_id: runId,
    }
    const existingIdx = messages.findIndex(
      (m) => m.role === 'tool_result' && m.tool_call_id === toolCallId && toolCallId !== '',
    )
    return existingIdx >= 0
      ? messages.map((m, i) => (i === existingIdx ? resultMsg : m))
      : [...messages, resultMsg]
  }

  if (event.type === 'citation') {
    const citation = data as unknown as CitationData
    return updateAssistant(messages, assistantId, now, runId, (msg) => {
      const prev = msg.metadata?.citations ?? []
      return {
        ...msg,
        metadata: {
          ...msg.metadata,
          citations: [...prev, citation],
        },
      }
    })
  }

  if (event.type === 'done' || event.type === 'error') {
    return updateAssistant(messages, assistantId, now, runId, (msg) => ({
      ...msg,
      content: finalizeOpenThinking(
        msg.content.filter((b) => b.type !== 'tool_call_streaming'),
        now,
      ),
    }))
  }

  return messages
}

/**
 * Commit the current assistant bubble on an `injected_message` SSE event,
 * insert the injected user/system message (preserving sender & background-task
 * metadata), and open a fresh assistant placeholder with `nextAssistantId`.
 */
export function applyInjectedMessageToMessages(
  messages: Message[],
  currentAssistantId: string,
  nextAssistantId: string,
  event: AgentEvent,
  now: number,
): Message[] {
  const data = (event.data ?? {}) as Record<string, unknown>
  const runId = event.run_id
  const text =
    typeof data.content === 'string' ? data.content : typeof data.text === 'string' ? data.text : ''

  // Finalize current assistant bubble; drop it if it never produced content.
  const finalized: Message[] = []
  for (const m of messages) {
    if (m.id === currentAssistantId && m.role === 'assistant') {
      const cleaned = finalizeOpenThinking(
        m.content.filter((b) => b.type !== 'tool_call_streaming'),
        now,
      )
      if (cleaned.length > 0) {
        finalized.push({ ...m, content: cleaned })
      }
    } else {
      finalized.push(m)
    }
  }

  const steerId = typeof data.steer_id === 'string' && data.steer_id ? data.steer_id : null
  const noticeId = typeof data.notice_id === 'string' && data.notice_id ? data.notice_id : null
  const dedupNoticeId = noticeId ?? steerId
  const messageId =
    typeof data.message_id === 'string' && data.message_id
      ? data.message_id
      : `injected-${steerId ?? noticeId ?? now}`

  // Deduplicate if this injected message or background-task notice was already hydrated.
  const alreadyPresent = messages.some((m) => {
    if (m.id === messageId) return true
    if (m.role === 'user') {
      const meta = m.metadata as Record<string, unknown> | undefined
      if (steerId && meta?.steer_id === steerId) return true
      if (dedupNoticeId && meta?.notice_id === dedupNoticeId) return true
    }
    return false
  })
  if (alreadyPresent) return messages

  const metadata: Record<string, unknown> = {}
  if (steerId) metadata.steer_id = steerId
  if (noticeId) metadata.notice_id = noticeId
  if (typeof data.execution_generation === 'number') {
    metadata.execution_generation = data.execution_generation
  }
  if (typeof data.sender_user_id === 'string') metadata.sender_user_id = data.sender_user_id
  if (typeof data.sender_display_name === 'string') {
    metadata.sender_display_name = data.sender_display_name
  }
  if (data.background_task && typeof data.background_task === 'object') {
    metadata.background_task = data.background_task
  }
  if (typeof data.source === 'string') metadata.source = data.source

  const injectedMsg: Message = {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: Math.floor(now / 1000),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  }

  const nextAssistant: Message = {
    id: nextAssistantId,
    role: 'assistant',
    content: [],
    timestamp: Math.floor(now / 1000),
    run_id: runId,
  }

  return [...finalized, injectedMsg, nextAssistant]
}

export function applyStreamEvent(
  messages: Message[],
  assistantId: string,
  event: AgentEvent,
  now = Date.now(),
): StreamReducerResult {
  return {
    messages: applyStreamEventToMessages(messages, assistantId, event, now),
    effects: extractStreamEffects(event, now),
  }
}

export function isActiveRunReconnectable(status: string | null | undefined): boolean {
  if (!status) return false
  return ![
    'completed',
    'failed',
    'cancelled',
    'canceled',
    'stale',
    'paused_hitl',
    'waiting_hitl',
  ].includes(status.toLowerCase())
}
