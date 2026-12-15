import {
  getToolResultPreviewContent,
  type AgentEvent,
  type ToolResultMessage,
} from '@cubeplex/core'

/* -------------------------------------------------------------------------- */
/* Pending Steer Queue                                                        */
/* -------------------------------------------------------------------------- */

export type PendingSteerStatus = 'queued' | 'sending' | 'error'

export interface PendingSteerItem {
  id: string
  content: string
  createdAt: number
  status: PendingSteerStatus
  error?: string
}

export interface EnqueueSteerOptions {
  id?: string
  createdAt?: number
}

let steerCounter = 0

function createSteerId(now: number): string {
  steerCounter += 1
  return `steer-${now}-${steerCounter}`
}

/**
 * Append a non-empty steer message to the queue in `queued` status.
 * Deduplicates if an item with the same `id` is already present.
 */
export function enqueueSteer(
  queue: PendingSteerItem[],
  content: string,
  options?: EnqueueSteerOptions,
): PendingSteerItem[] {
  const trimmed = content.trim()
  if (!trimmed) return queue
  const createdAt = options?.createdAt ?? Date.now()
  const id = options?.id ?? createSteerId(createdAt)
  if (queue.some((item) => item.id === id)) return queue
  return [
    ...queue,
    {
      id,
      content: trimmed,
      createdAt,
      status: 'queued',
    },
  ]
}

/**
 * Transition a queued/errored steer item to `sending` and clear any prior error.
 */
export function markSteerSending(queue: PendingSteerItem[], id: string): PendingSteerItem[] {
  let changed = false
  const next = queue.map((item) => {
    if (item.id !== id) return item
    if (item.status === 'sending' && item.error === undefined) return item
    changed = true
    return {
      id: item.id,
      content: item.content,
      createdAt: item.createdAt,
      status: 'sending' as const,
    }
  })
  return changed ? next : queue
}

/**
 * Mark a steer item as failed with an error message so the user can retry or remove it.
 */
export function markSteerError(
  queue: PendingSteerItem[],
  id: string,
  error: string,
): PendingSteerItem[] {
  let changed = false
  const next = queue.map((item) => {
    if (item.id !== id) return item
    changed = true
    return {
      ...item,
      status: 'error' as const,
      error: error.trim() || 'Failed to send steer',
    }
  })
  return changed ? next : queue
}

/**
 * Remove a steer item once it has been sent / acknowledged by the server.
 * Accepts either a steer `id` string or a matcher `{ id?, content? }` (useful
 * when matching an `injected_message` SSE event by `steer_id` or `content`).
 */
export function markSteerSent(
  queue: PendingSteerItem[],
  matcher: string | { id?: string | null; content?: string | null },
): PendingSteerItem[] {
  if (queue.length === 0) return queue
  const targetId = typeof matcher === 'string' ? matcher : (matcher.id ?? undefined)
  if (targetId) {
    const idx = queue.findIndex((item) => item.id === targetId)
    if (idx !== -1) {
      return [...queue.slice(0, idx), ...queue.slice(idx + 1)]
    }
  }
  const targetContent = typeof matcher === 'string' ? undefined : matcher.content?.trim()
  if (targetContent) {
    const idx = queue.findIndex(
      (item) =>
        (item.status === 'queued' || item.status === 'sending') &&
        item.content.trim() === targetContent,
    )
    if (idx !== -1) {
      return [...queue.slice(0, idx), ...queue.slice(idx + 1)]
    }
  }
  return queue
}

/**
 * Cancel / remove a pending steer item by ID.
 */
export function removeSteer(queue: PendingSteerItem[], id: string): PendingSteerItem[] {
  const next = queue.filter((item) => item.id !== id)
  return next.length === queue.length ? queue : next
}

/**
 * Return the next steer eligible to send, or `null` if one is already in flight
 * or none are queued.
 */
export function nextQueuedSteer(queue: PendingSteerItem[]): PendingSteerItem | null {
  if (queue.some((item) => item.status === 'sending')) return null
  return queue.find((item) => item.status === 'queued') ?? null
}

/* -------------------------------------------------------------------------- */
/* Retry & Failover Banner Extraction                                         */
/* -------------------------------------------------------------------------- */

export interface RetryBannerState {
  modelRef: string
  reason: string
  attempt: number
  waitSeconds: number
  receivedAt: number
}

export interface FailoverBannerItem {
  id: string
  failedRef: string
  nextRef: string | null
  reason: string
  exhausted: boolean
  receivedAt: number
}

export interface StreamBannerState {
  retry: RetryBannerState | null
  failovers: FailoverBannerItem[]
}

export const EMPTY_STREAM_BANNER_STATE: StreamBannerState = {
  retry: null,
  failovers: [],
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Extract a `RetryBannerState` from a `model_retry` (or `retry`) AgentEvent.
 */
export function extractRetryBanner(event: AgentEvent, now = Date.now()): RetryBannerState | null {
  const rawType = event.type as string
  if (rawType !== 'model_retry' && rawType !== 'retry') return null
  const data = (event.data ?? {}) as Record<string, unknown>
  const modelRef = asString(data.model_ref) ?? asString(data.model) ?? 'model'
  const reason = typeof data.reason === 'string' ? data.reason.trim() : ''
  const attemptRaw = asNumber(data.attempt)
  const attempt = attemptRaw !== null && attemptRaw >= 1 ? Math.floor(attemptRaw) : 1
  const waitRaw = asNumber(data.wait_s) ?? asNumber(data.wait_seconds) ?? 0
  const waitSeconds = waitRaw > 0 ? waitRaw : 0
  return {
    modelRef,
    reason,
    attempt,
    waitSeconds,
    receivedAt: now,
  }
}

/**
 * Extract a `FailoverBannerItem` from a `model_failover` (or `failover`) AgentEvent.
 * Preserves `nextRef: null` as `exhausted: true` (never renders `"null"`).
 */
export function extractFailoverBanner(
  event: AgentEvent,
  now = Date.now(),
): FailoverBannerItem | null {
  const rawType = event.type as string
  if (rawType !== 'model_failover' && rawType !== 'failover') return null
  const data = (event.data ?? {}) as Record<string, unknown>
  const failedRef = asString(data.failed_ref) ?? asString(data.from_model) ?? 'model'
  const rawNext = data.next_ref ?? data.to_model ?? null
  const nextRef = typeof rawNext === 'string' && rawNext.trim().length > 0 ? rawNext.trim() : null
  const reason = typeof data.reason === 'string' ? data.reason.trim() : ''
  const id =
    asString(event.event_id) ??
    `failover-${failedRef}-${nextRef ?? 'exhausted'}-${event.timestamp || now}`
  return {
    id,
    failedRef,
    nextRef,
    reason,
    exhausted: nextRef === null,
    receivedAt: now,
  }
}

/**
 * Pure reducer that updates retry/failover banner state as stream events arrive.
 * Matches Web behavior:
 * - `model_retry` replaces the active retry banner in place.
 * - `model_failover` clears any active retry banner and appends a failover notice.
 * - `text_delta`, `reasoning`, `tool_call`, `done`, `error` clear the retry banner
 *   while keeping failover notices visible for the turn.
 */
export function applyBannerEvent(
  state: StreamBannerState,
  event: AgentEvent,
  now = Date.now(),
): StreamBannerState {
  const retry = extractRetryBanner(event, now)
  if (retry) {
    return {
      ...state,
      retry,
    }
  }

  const failover = extractFailoverBanner(event, now)
  if (failover) {
    const exists = state.failovers.some((item) => item.id === failover.id)
    return {
      retry: null,
      failovers: exists ? state.failovers : [...state.failovers, failover],
    }
  }

  if (
    state.retry !== null &&
    (event.type === 'text_delta' ||
      event.type === 'reasoning' ||
      event.type === 'tool_call' ||
      event.type === 'done' ||
      event.type === 'error')
  ) {
    return {
      ...state,
      retry: null,
    }
  }

  return state
}

/* -------------------------------------------------------------------------- */
/* Rich Tool Card Detection & Parsers                                         */
/* -------------------------------------------------------------------------- */

export const RICH_TOOL_CARD_NAMES = [
  'subagent',
  'save_artifact',
  'generate_image',
  'present_file',
  'show_widget',
] as const

export type RichToolCardName = (typeof RICH_TOOL_CARD_NAMES)[number]

const RICH_TOOL_SET = new Set<string>(RICH_TOOL_CARD_NAMES)

export function isRichToolCard(name: string): name is RichToolCardName {
  return RICH_TOOL_SET.has(name)
}

export type RichToolStatus = 'running' | 'done' | 'error'

export interface ParsedSubagentCard {
  kind: 'subagent'
  name: string
  role: string
  task: string
  status: RichToolStatus
  resultSummary: string
}

export interface ParsedSaveArtifactCard {
  kind: 'save_artifact'
  artifactId: string | null
  conversationId: string | null
  title: string
  artifactType: string
  version: number | null
  mimeType: string | null
  entryFile: string | null
  status: RichToolStatus
  errorMessage: string | null
}

export interface ParsedGenerateImageCard {
  kind: 'generate_image'
  prompt: string
  artifactId: string | null
  conversationId: string | null
  title: string
  previewPath: string | null
  version: number | null
  status: RichToolStatus
  errorMessage: string | null
}

export interface ParsedPresentFileCard {
  kind: 'present_file'
  fileId: string | null
  conversationId: string | null
  filename: string
  path: string | null
  caption: string | null
  mimeType: string | null
  sizeBytes: number | null
  kindLabel: string | null
  width: number | null
  height: number | null
  contentPath: string | null
  status: RichToolStatus
  errorMessage: string | null
}

export interface ParsedShowWidgetCard {
  kind: 'show_widget'
  title: string
  widgetCode: string
  width: number | null
  height: number | null
  isStreaming: boolean
  status: RichToolStatus
  errorMessage: string | null
}

export type ParsedRichToolCard =
  | ParsedSubagentCard
  | ParsedSaveArtifactCard
  | ParsedGenerateImageCard
  | ParsedPresentFileCard
  | ParsedShowWidgetCard

export interface ParseRichToolContext {
  workspaceId?: string | null
  conversationId?: string | null
  running?: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Best-effort extraction of a string field from partial JSON (used while a tool
 * call's arguments are still streaming).
 */
export function extractPartialJsonString(raw: string, key: string): string | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    const obj = asRecord(parsed)
    if (obj && typeof obj[key] === 'string') return obj[key] as string
  } catch {
    // Fall back to regex prefix extraction for partial JSON.
  }
  const keyRe = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*"`)
  const match = keyRe.exec(raw)
  if (!match) return null
  const start = match.index + match[0].length
  let out = ''
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"') break
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      i += 1
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '"' || next === '\\' || next === '/') out += next
      else out += next
      continue
    }
    out += ch
  }
  return out || null
}

function normalizeArgs(args: Record<string, unknown> | string | undefined): {
  record: Record<string, unknown>
  rawString: string | null
} {
  if (!args) return { record: {}, rawString: null }
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args)
      const rec = asRecord(parsed)
      if (rec) return { record: rec, rawString: args }
    } catch {
      // Partial streaming JSON
    }
    return { record: {}, rawString: args }
  }
  return { record: args, rawString: null }
}

function getArgString(
  args: { record: Record<string, unknown>; rawString: string | null },
  key: string,
): string | null {
  const fromRec = asString(args.record[key])
  if (fromRec) return fromRec
  if (args.rawString) {
    const partial = extractPartialJsonString(args.rawString, key)
    if (partial && partial.trim()) return partial
  }
  return null
}

function extractResultInfo(result: ToolResultMessage | string | null | undefined): {
  text: string
  json: Record<string, unknown> | null
  isError: boolean
  hasResult: boolean
} {
  if (result == null) {
    return { text: '', json: null, isError: false, hasResult: false }
  }
  const text = typeof result === 'string' ? result : getToolResultPreviewContent(result)
  const isError = typeof result === 'string' ? false : Boolean(result.is_error)
  let json: Record<string, unknown> | null = null
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      json = asRecord(JSON.parse(trimmed))
    } catch {
      json = null
    }
  }
  return { text, json, isError, hasResult: true }
}

function resolveStatus(hasResult: boolean, isError: boolean, running?: boolean): RichToolStatus {
  if (isError) return 'error'
  if (hasResult) return 'done'
  if (running) return 'running'
  return 'running'
}

export function buildArtifactImagePreviewPath(
  conversationId: string,
  artifactId: string,
  version: number,
  entryFile: string,
  workspaceId?: string | null,
): string {
  const cleanedEntry = entryFile.replace(/^\/+/, '')
  const encodedPath = cleanedEntry
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
  const prefix = workspaceId ? `/api/v1/ws/${encodeURIComponent(workspaceId)}` : '/api/v1'
  return `${prefix}/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifactId)}/preview/v${version}/${encodedPath}`
}

export function buildPresentedFileContentPath(
  conversationId: string,
  fileId: string,
  workspaceId?: string | null,
): string {
  const prefix = workspaceId ? `/api/v1/ws/${encodeURIComponent(workspaceId)}` : '/api/v1'
  return `${prefix}/conversations/${encodeURIComponent(conversationId)}/presented-files/${encodeURIComponent(fileId)}/content`
}

export function parseSubagentCard(
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedSubagentCard {
  const norm = normalizeArgs(args)
  const res = extractResultInfo(result)
  const name = getArgString(norm, 'name') ?? 'Subagent'
  const role = getArgString(norm, 'role') ?? ''
  const task =
    getArgString(norm, 'task') ??
    getArgString(norm, 'description') ??
    getArgString(norm, 'prompt') ??
    ''
  const summaryFromJson =
    asString(res.json?.summary) ??
    asString(res.json?.result) ??
    asString(res.json?.output) ??
    asString(res.json?.message)
  const resultSummary = summaryFromJson ?? res.text.trim()
  const hasJsonError = Boolean(res.json?.error)
  const status = resolveStatus(res.hasResult, res.isError || hasJsonError, ctx?.running)

  return {
    kind: 'subagent',
    name,
    role,
    task,
    status,
    resultSummary,
  }
}

export function parseSaveArtifactCard(
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedSaveArtifactCard {
  const norm = normalizeArgs(args)
  const res = extractResultInfo(result)
  const artifact = asRecord(res.json?.artifact)

  const artifactId =
    asString(artifact?.id) ?? asString(res.json?.artifact_id) ?? getArgString(norm, 'artifact_id')
  const conversationId =
    asString(artifact?.conversation_id) ??
    asString(res.json?.conversation_id) ??
    ctx?.conversationId ??
    null
  const title =
    asString(artifact?.name) ??
    getArgString(norm, 'name') ??
    getArgString(norm, 'title') ??
    getArgString(norm, 'path') ??
    'Artifact'
  const artifactType =
    asString(artifact?.artifact_type) ??
    getArgString(norm, 'artifact_type') ??
    getArgString(norm, 'type') ??
    'file'
  const version = asNumber(artifact?.version) ?? asNumber(res.json?.version)
  const mimeType = asString(artifact?.mime_type) ?? getArgString(norm, 'mime_type')
  const entryFile =
    asString(artifact?.entry_file) ?? asString(artifact?.path) ?? getArgString(norm, 'path')
  const hasError = res.isError || Boolean(res.json?.error)
  const status = resolveStatus(res.hasResult, hasError, ctx?.running)
  const errorMessage = hasError
    ? (asString(res.json?.error) ?? (res.text.trim() || 'Failed to save artifact'))
    : null

  return {
    kind: 'save_artifact',
    artifactId,
    conversationId,
    title,
    artifactType,
    version,
    mimeType,
    entryFile,
    status,
    errorMessage,
  }
}

export function parseGenerateImageCard(
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedGenerateImageCard {
  const norm = normalizeArgs(args)
  const res = extractResultInfo(result)
  const artifact = asRecord(res.json?.artifact)

  const prompt = getArgString(norm, 'prompt') ?? ''
  const artifactId = asString(artifact?.id) ?? asString(res.json?.artifact_id)
  const conversationId =
    asString(artifact?.conversation_id) ??
    asString(res.json?.conversation_id) ??
    ctx?.conversationId ??
    null
  const title = asString(artifact?.name) ?? (prompt || 'Generated image')
  const version = asNumber(artifact?.version) ?? 1
  const entryFile =
    asString(artifact?.entry_file) ??
    asString(artifact?.path)?.split('/').filter(Boolean).pop() ??
    asString(artifact?.name) ??
    null

  let previewPath: string | null =
    asString(res.json?.image_url) ?? asString(res.json?.url) ?? asString(artifact?.url)
  if (!previewPath && artifactId && conversationId && entryFile) {
    previewPath = buildArtifactImagePreviewPath(
      conversationId,
      artifactId,
      version,
      entryFile,
      ctx?.workspaceId,
    )
  }

  const hasError = res.isError || Boolean(res.json?.error)
  const status = resolveStatus(res.hasResult, hasError, ctx?.running)
  const errorMessage = hasError
    ? (asString(res.json?.error) ?? (res.text.trim() || 'Image generation failed'))
    : null

  return {
    kind: 'generate_image',
    prompt,
    artifactId,
    conversationId,
    title,
    previewPath,
    version: artifact ? version : null,
    status,
    errorMessage,
  }
}

export function parsePresentFileCard(
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedPresentFileCard {
  const norm = normalizeArgs(args)
  const res = extractResultInfo(result)
  const presented = asRecord(res.json?.presented_file)

  const fileId = asString(presented?.id) ?? asString(res.json?.file_id)
  const conversationId =
    asString(presented?.conversation_id) ??
    asString(res.json?.conversation_id) ??
    ctx?.conversationId ??
    null
  const argPath = getArgString(norm, 'path')
  const argFilename = argPath ? (argPath.split('/').filter(Boolean).pop() ?? argPath) : null
  const filename = asString(presented?.filename) ?? argFilename ?? 'File'
  const caption = asString(presented?.caption) ?? getArgString(norm, 'caption')
  const mimeType = asString(presented?.mime_type)
  const sizeBytes = asNumber(presented?.size_bytes)
  const kindLabel = asString(presented?.kind)
  const width = asNumber(presented?.width)
  const height = asNumber(presented?.height)
  const contentPath =
    fileId && conversationId
      ? buildPresentedFileContentPath(conversationId, fileId, ctx?.workspaceId)
      : null

  const hasError =
    res.isError || Boolean(res.json?.error) || (res.hasResult && !presented && !fileId)
  const status = resolveStatus(res.hasResult, hasError, ctx?.running)
  const errorMessage = hasError
    ? (asString(res.json?.error) ?? (res.text.trim() || 'Failed to present file'))
    : null

  return {
    kind: 'present_file',
    fileId,
    conversationId,
    filename,
    path: argPath,
    caption,
    mimeType,
    sizeBytes,
    kindLabel,
    width,
    height,
    contentPath,
    status,
    errorMessage,
  }
}

export function parseShowWidgetCard(
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedShowWidgetCard {
  const norm = normalizeArgs(args)
  const res = extractResultInfo(result)
  const isStreaming = typeof args === 'string' && Object.keys(norm.record).length === 0
  const title = getArgString(norm, 'title') ?? 'Interactive Widget'
  const widgetCode = getArgString(norm, 'widget_code') ?? ''
  const width = asNumber(norm.record.width)
  const height = asNumber(norm.record.height)

  const hasError = res.isError || Boolean(res.json?.error)
  const status: RichToolStatus = hasError
    ? 'error'
    : isStreaming || (ctx?.running && !widgetCode)
      ? 'running'
      : 'done'
  const errorMessage = hasError
    ? (asString(res.json?.error) ?? (res.text.trim() || 'Widget render error'))
    : null

  return {
    kind: 'show_widget',
    title,
    widgetCode,
    width,
    height,
    isStreaming,
    status,
    errorMessage,
  }
}

export function parseRichToolCard(
  name: RichToolCardName,
  args: Record<string, unknown> | string | undefined,
  result?: ToolResultMessage | string | null,
  ctx?: ParseRichToolContext,
): ParsedRichToolCard {
  switch (name) {
    case 'subagent':
      return parseSubagentCard(args, result, ctx)
    case 'save_artifact':
      return parseSaveArtifactCard(args, result, ctx)
    case 'generate_image':
      return parseGenerateImageCard(args, result, ctx)
    case 'present_file':
      return parsePresentFileCard(args, result, ctx)
    case 'show_widget':
      return parseShowWidgetCard(args, result, ctx)
  }
}
