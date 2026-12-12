import type { AgentEvent, ReasoningControl } from '../types'
import { fetchWithClient, toApiError, type ApiClient } from './client'
import type { ExecutionTargetType } from './desktopDevices'
import { streamRun } from './runStreams'

/**
 * Request body for ``POST /api/v1/conversations/{id}/messages``.
 *
 * ``model_key`` selects the model (a tier name or a custom label — the
 * resolved chain lives server-side). ``null`` or omitted means "use the
 * workspace default". ``reasoning`` overrides the per-message reasoning control
 * and is sticky across messages on the composer side, so it is sent on every
 * request rather than only when it changes.
 */
export interface SendMessageRequest {
  client_message_id: string
  content: string
  attachments?: string[]
  model_key?: string | null
  reasoning?: ReasoningControl | null
  execution_target_type?: ExecutionTargetType
  execution_device_id?: string | null
}

export interface CancelRunResponse {
  run_id: string
  accepted: boolean
  cleanup_pending: boolean
}

export async function cancelActiveRun(
  client: ApiClient,
  conversationId: string,
  runId: string,
): Promise<CancelRunResponse> {
  const res = await client.post(`/api/v1/conversations/${conversationId}/cancel`, {
    run_id: runId,
  })
  if (!res.ok) {
    throw await toApiError(res)
  }
  return (await res.json()) as CancelRunResponse
}

export interface StopAllResponse {
  execution_generation: number
  accepted: boolean
  cleanup_pending: boolean
}

export async function getAdmittedRunId(
  client: ApiClient,
  conversationId: string,
  clientMessageId: string,
): Promise<string | null> {
  const params = new URLSearchParams({ client_message_id: clientMessageId })
  const res = await client.get(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/admitted-run?${params.toString()}`,
  )
  if (!res.ok) throw await toApiError(res)
  return ((await res.json()) as { run_id: string | null }).run_id
}

export async function getConversationExecutionGeneration(
  client: ApiClient,
  conversationId: string,
): Promise<number> {
  const res = await client.get(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/execution-generation`,
  )
  if (!res.ok) throw await toApiError(res)
  return ((await res.json()) as { execution_generation: number }).execution_generation
}

export async function stopAllConversationWork(
  client: ApiClient,
  conversationId: string,
  executionGeneration: number,
): Promise<StopAllResponse> {
  const res = await client.post(`/api/v1/conversations/${conversationId}/stop-all`, {
    execution_generation: executionGeneration,
  })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as StopAllResponse
}

export interface SteerRunResponse {
  status:
    | 'steered'
    | 'published'
    | 'no_active_run'
    | 'queued'
    | 'dispatched'
    | 'injected'
    | 'cancelled'
    | 'failed'
  run_id: string | null
  steer_id: string
}

export async function steerRun(
  client: ApiClient,
  conversationId: string,
  content: string,
  steerId: string,
): Promise<SteerRunResponse> {
  const res = await client.post(`/api/v1/conversations/${conversationId}/steer`, {
    content,
    steer_id: steerId,
  })
  if (!res.ok) {
    throw await toApiError(res)
  }
  return (await res.json()) as SteerRunResponse
}

export interface CancelSteerResponse {
  status: 'accepted' | 'cancelled' | 'not_found' | 'published' | 'no_active_run' | 'injected'
  run_id: string | null
}

export async function cancelSteer(
  client: ApiClient,
  conversationId: string,
  steerId: string,
): Promise<CancelSteerResponse> {
  const res = await client.post(`/api/v1/conversations/${conversationId}/steer/cancel`, {
    steer_id: steerId,
  })
  if (!res.ok) {
    throw await toApiError(res)
  }
  return (await res.json()) as CancelSteerResponse
}

export interface SandboxConfirmResponse {
  status: 'delivered' | 'published' | 'no_active_run'
  run_id: string | null
}

export async function submitSandboxConfirm(
  client: ApiClient,
  conversationId: string,
  questionId: string,
  decision: 'approve' | 'deny',
  reason?: string,
): Promise<SandboxConfirmResponse> {
  const res = await client.post(
    `/api/v1/conversations/${conversationId}/sandbox-confirm/${questionId}`,
    { decision, reason: reason ?? null },
  )
  // Surface the typed ApiError so callers can branch on the resume-path
  // 4xx codes (``resume_in_flight`` / ``stale_answer`` / ``conversation_moved``
  // / ``no_pending``) instead of a generic HTTP-status string.
  if (!res.ok) {
    throw await toApiError(res)
  }
  return (await res.json()) as SandboxConfirmResponse
}

export interface AskUserResponse {
  status: 'delivered' | 'published' | 'no_active_run'
  run_id: string | null
}

export async function submitAskUserAnswer(
  client: ApiClient,
  conversationId: string,
  questionId: string,
  answers: Record<string, string | string[]>,
): Promise<AskUserResponse> {
  const res = await client.post(`/api/v1/conversations/${conversationId}/ask-user/${questionId}`, {
    answers,
  })
  if (!res.ok) {
    throw await toApiError(res)
  }
  return (await res.json()) as AskUserResponse
}

async function* readLines(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<string> {
  let buffer = ''
  const decoder = new TextDecoder()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      yield line
    }
  }
  if (buffer) yield buffer
}

export async function* streamMessages(
  client: ApiClient,
  conversationId: string,
  content: string,
  attachmentIds?: string[],
  signal?: AbortSignal,
  options?: {
    client_message_id?: string
    model_key?: string | null
    reasoning?: ReasoningControl | null
    execution_target_type?: ExecutionTargetType
    execution_device_id?: string | null
    /**
     * Fires as soon as the POST returns a run id, BEFORE any event is
     * yielded — only on the JSON-then-tail path (the production path
     * through the Next.js SSE proxy). The direct-SSE path keeps it
     * unset; callers fall back to `currentRunId` derived from later
     * events. This is the only seam where the store can learn the run
     * id for an in-flight send so optimistic messages can be stamped
     * (e.g. for "fork from this message" to work without reload).
     */
    onRunId?: (runId: string) => void
  },
): AsyncGenerator<AgentEvent> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
  }

  const requestBody: SendMessageRequest = {
    client_message_id: options?.client_message_id ?? globalThis.crypto.randomUUID(),
    content,
  }
  if (attachmentIds && attachmentIds.length) requestBody.attachments = attachmentIds
  // ``null`` is intentional: backend treats it the same as a missing key
  // (workspace default), but sending it explicitly lets us round-trip the
  // user's "no model chosen" choice when the prior turn had one.
  if (options?.model_key !== undefined) requestBody.model_key = options.model_key
  if (options?.reasoning !== undefined) requestBody.reasoning = options.reasoning
  if (options?.execution_target_type !== undefined) {
    requestBody.execution_target_type = options.execution_target_type
  }
  if (options?.execution_device_id !== undefined) {
    requestBody.execution_device_id = options.execution_device_id
  }
  try {
    const res = await fetchWithClient(client, `/api/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify(requestBody),
      signal,
    })

    if (!res.ok) {
      const error = await toApiError(res)
      const activeRunConflict = res.status === 409
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        data: {
          error_code: activeRunConflict ? 'active_run_conflict' : (error.code ?? 'http_error'),
          params: { http_status: res.status },
          message: error.message,
        },
        agent_id: null,
        agent_name: null,
      } as AgentEvent
      return
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream')) {
      const reader = res.body?.getReader()
      if (!reader) return
      // SSE branch: no JSON {run_id} envelope to pluck. Every payload
      // ``run_manager._publish_event`` produces already carries ``run_id``
      // at the top level, so fire ``onRunId`` on the first event that has
      // one. Skipping the JSON-branch handshake here would leave
      // ``currentRunId`` null for the whole turn — the fresh assistant +
      // tool messages would stamp ``run_id: null`` and Fork would stay
      // disabled on the just-finished turn until reload.
      let runIdReported = false
      try {
        for await (const line of readLines(reader)) {
          if (line.startsWith('data: ')) {
            try {
              const event = JSON.parse(line.slice(6)) as AgentEvent
              if (!runIdReported && event.run_id) {
                options?.onRunId?.(event.run_id)
                runIdReported = true
              }
              yield event
            } catch {
              // skip malformed lines
            }
          }
        }
      } finally {
        reader.releaseLock()
      }
      return
    }

    const body = (await res.json()) as { run_id: string }
    options?.onRunId?.(body.run_id)
    for await (const event of streamRun(client, conversationId, body.run_id, undefined, signal)) {
      yield event
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return
    // Transport loss is not a run failure — the store reattaches via GET.
    throw err
  }
}
