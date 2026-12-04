// frontend/packages/core/src/types/events.ts
import type { CitationData } from './citation'
// Mirrors cubeloop's content-block union (cubeloop/providers/base.py): TextContent,
// ThinkingContent, ToolCall. `tool_call_streaming` is a frontend-only block used
// during live SSE to render partial tool-call args before the full call lands.
export type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'thinking'
      thinking: string
      started_at?: number // milliseconds since epoch (live) / cubeloop seconds * 1000 (bootstrap)
      duration_ms?: number
    }
  | {
      type: 'tool_call'
      id: string
      name: string
      arguments: Record<string, unknown>
    }
  | {
      type: 'tool_call_streaming'
      name: string
      args_text: string
      tool_call_id: string | null
      index: number
    }

export interface TodoItem {
  id: string | null
  description: string
  status: 'pending' | 'in_progress' | 'blocked' | 'completed'
}

export interface ToolCallRef {
  agent_id: string | null
  tool_call_id: string | null
  index: number | null
}

export type PanelContentType =
  | 'search'
  | 'code_execute'
  | 'web_fetch'
  | 'terminal'
  | 'write'
  | 'edit'
  | 'generic'
  | 'artifact'
  | 'skill'
  | 'read'

export type AgentEventType =
  | 'text_delta'
  | 'reasoning'
  | 'tool_call'
  | 'tool_call_delta'
  | 'tool_result'
  | 'nested_tool_call'
  | 'artifact'
  | 'presented_file'
  | 'error'
  | 'done'
  | 'citation'
  | 'status'
  | 'usage'
  | 'injected_message'
  | 'sandbox_confirm_request'
  | 'sandbox_confirm_resolved'
  | 'ask_user_request'
  | 'ask_user_resolved'
  | 'model_failover'
  | 'model_retry'

/**
 * Slider values used by the composer. ``off`` maps to ``ReasoningControl.mode =
 * "off"``; the other values map to ``mode = "on"`` with the same effort.
 */
export type ThinkingLevel =
  'default' | 'off' | 'on' | 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'max'

export type ReasoningMode = 'off' | 'auto' | 'on'
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'max'
export type ReasoningSummary = 'none' | 'auto' | 'detailed' | 'summarized'

export interface ReasoningControl {
  mode: ReasoningMode
  effort?: ReasoningEffort
  summary: ReasoningSummary
}

/**
 * Emitted by the backend ``FallbackBoundModel`` chain when a leg fails and
 * the next leg takes over. ``next_ref === null`` signals chain exhaustion
 * (no further leg to try) — UI must render a chain-exhausted summary rather
 * than the literal string ``"null"``. Sibling type in
 * ``frontend/packages/web/lib/types/events.ts`` is kept for the web-package
 * banner component; the message store re-uses this definition.
 */
export interface FailoverEvent extends AgentEvent {
  type: 'model_failover'
  data: {
    failed_ref: string
    next_ref: string | null
    reason: string
  }
}

/**
 * Emitted by cubeloop ``FallbackBoundModel.on_retry`` before a same-model
 * retry sleep. ``wait_s`` is 0 when cubeloop retries immediately.
 */
export interface RetryEvent extends AgentEvent {
  type: 'model_retry'
  data: {
    model_ref: string
    reason: string
    attempt: number
    wait_s: number
  }
}

export interface AgentEvent {
  type: AgentEventType
  timestamp: string
  data: Record<string, unknown>
  agent_id: string | null
  agent_name: string | null
  event_id?: string
  // Set by the backend ``run_manager._publish_event`` on every payload it
  // emits. The send/streamMessages path uses the first event that carries
  // it to populate ``currentRunId`` on the direct-SSE branch (the JSON
  // branch learns it from the POST response body instead).
  run_id?: string | null
}

export interface TextDeltaEvent extends AgentEvent {
  type: 'text_delta'
  data: {
    content: string
    usage?: {
      input_tokens: number
      output_tokens: number
    }
  }
}

export interface ReasoningEvent extends AgentEvent {
  type: 'reasoning'
  data: { content: string }
}

export interface ToolCallEvent extends AgentEvent {
  type: 'tool_call'
  data: {
    tool_call_id: string
    name: string
    arguments: Record<string, unknown>
    started_at?: string
  }
}

export interface ToolCallDeltaEvent extends AgentEvent {
  type: 'tool_call_delta'
  data: {
    tool_call_id: string | null
    name: string | null
    args_delta: string
    index: number | null
  }
}

export interface NestedStep {
  kind: string
  name: string
  phase: string
  step_id: string
  summary: string
}

export function nestedStepsFromDetails(details: unknown): NestedStep[] | undefined {
  if (!details || typeof details !== 'object' || !('nested_steps' in details)) return undefined
  const raw = (details as { nested_steps?: unknown }).nested_steps
  if (!Array.isArray(raw)) return undefined
  const steps = mergeNestedSteps(
    raw.filter(
      (step): step is NestedStep =>
        Boolean(step) &&
        typeof step === 'object' &&
        typeof (step as NestedStep).name === 'string' &&
        typeof (step as NestedStep).phase === 'string',
    ),
  )
  return steps.length > 0 ? steps : undefined
}

/** One row per step_id. A later phase replaces the earlier one. */
export function mergeNestedSteps(steps: NestedStep[]): NestedStep[] {
  const order: string[] = []
  const byId = new Map<string, NestedStep>()
  steps.forEach((step, index) => {
    const id = step.step_id || `anon-${index}`
    if (!byId.has(id)) order.push(id)
    const previous = byId.get(id)
    byId.set(id, {
      kind: step.kind || previous?.kind || '',
      name: step.name || previous?.name || '',
      phase: step.phase || previous?.phase || '',
      step_id: step.step_id,
      summary: step.summary || previous?.summary || '',
    })
  })
  return order.map((id) => byId.get(id)!)
}

export interface NestedToolCallEvent extends AgentEvent {
  type: 'nested_tool_call'
  data: {
    parent_tool_call_id: string
    kind: string
    name: string
    phase: string
    step_id: string
    summary: string
  }
}

export interface ToolResultEvent extends AgentEvent {
  type: 'tool_result'
  data: {
    tool_name: string
    tool_call_id: string
    content: string
    started_at?: string
    content_type?: string
    details?: unknown
  }
}

export interface ArtifactEventData {
  action: 'created' | 'updated'
  artifact: {
    id: string
    conversation_id: string
    name: string
    artifact_type: 'file' | 'website' | 'code' | 'document' | 'image' | 'data'
    path: string
    entry_file?: string | null
    mime_type?: string | null
    description?: string | null
    created_at: string
    updated_at: string
    version: number
  }
}

export interface ArtifactEvent extends AgentEvent {
  type: 'artifact'
  data: ArtifactEventData & Record<string, unknown>
}

export interface CitationEvent extends AgentEvent {
  type: 'citation'
  data: CitationData & Record<string, unknown>
}

export interface ErrorEventData {
  error_code: string
  params?: Record<string, unknown>
  message: string
  details?: string
  [key: string]: unknown
}

export interface ErrorEvent extends AgentEvent {
  type: 'error'
  data: ErrorEventData
}

export interface DoneEvent extends AgentEvent {
  type: 'done'
  data: Record<string, unknown>
}

export interface InjectedMessageEvent extends AgentEvent {
  type: 'injected_message'
  data: {
    content: string
    steer_id: string
    sender_user_id?: string
    sender_display_name?: string
    source?: string
    notice_id?: string
    execution_generation?: number
  }
}

export interface SandboxConfirmRequestEvent extends AgentEvent {
  type: 'sandbox_confirm_request'
  data: {
    question_id: string
    tool_call_id: string
    command: string
    matched_pattern: string | null
    timeout_seconds: number | null
    actor_user_id?: string | null
    actor_display_name?: string | null
  }
}

export interface SandboxConfirmResolvedEvent extends AgentEvent {
  type: 'sandbox_confirm_resolved'
  data: {
    question_id: string
    // 'policy_overridden' is a synthetic decision emitted by the respond path
    // when it detects a dangling pending caused by an org sandbox policy
    // change during the pause (see backend _emit_synthetic_resolved, T12).
    decision: 'approve' | 'deny' | 'policy_overridden' | null
    cancelled: boolean
    timed_out: boolean
    reason: string | null
  }
}

export interface AskOption {
  label: string
  value: string
  description: string | null
  allow_input: boolean
}

export interface AskQuestion {
  key: string
  prompt: string
  options: AskOption[] | null
  multi_select: boolean
  required: boolean
}

export interface AskUserRequestEvent extends AgentEvent {
  type: 'ask_user_request'
  data: {
    question_id: string
    questions: AskQuestion[]
    timeout_seconds: number | null
    actor_user_id?: string | null
    actor_display_name?: string | null
  }
}

export interface AskUserResolvedEvent extends AgentEvent {
  type: 'ask_user_resolved'
  data: {
    question_id: string
    answers: Record<string, string | string[]> | null
    cancelled: boolean
    timed_out: boolean
    // Backend explanation for a cancelled/timed_out resolve. The respond path
    // sets reason='policy_overridden' when a dangling pending is caused by an
    // org sandbox policy change during the pause (T12).
    reason?: string | null
  }
}

/**
 * Cold-start fallback payload returned by the bootstrap endpoint when the
 * Redis stream replay has aged out but the conversation still has an
 * unresolved HITL request. Mirrors backend ``serialize_pending_hitl``
 * (see :mod:`cubeplex.streams.hitl_resume`).
 */
export type PendingHitl =
  | {
      run_id: string
      question_id: string
      kind: 'ask_user'
      requested_at: string
      questions: AskQuestion[]
      actor_user_id?: string | null
      actor_display_name?: string | null
    }
  | {
      run_id: string
      question_id: string
      kind: 'sandbox_confirm'
      requested_at: string
      tool_call_id: string
      command: string
      matched_pattern: string
      actor_user_id?: string | null
      actor_display_name?: string | null
    }

export type StatusPhase = 'sandbox_creating' | 'sandbox_ready' | 'sandbox_failed'

export interface StatusEvent extends AgentEvent {
  type: 'status'
  data: { phase: StatusPhase; detail?: string }
}

export interface TurnUsage {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

export interface SessionUsage {
  total_input_tokens: number
  total_output_tokens: number
  total_cache_read_tokens: number
  total_cache_write_tokens: number
}

export interface UsageSummary {
  turn: TurnUsage
  session: SessionUsage
  context_window: number
  context_tokens?: number
}
