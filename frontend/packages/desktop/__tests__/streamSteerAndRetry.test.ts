import { describe, expect, it } from 'vitest'
import type { AgentEvent, ToolResultMessage } from '@cubeplex/core'
import {
  EMPTY_STREAM_BANNER_STATE,
  applyBannerEvent,
  enqueueSteer,
  extractFailoverBanner,
  extractPartialJsonString,
  extractRetryBanner,
  isRichToolCard,
  markSteerError,
  markSteerSending,
  markSteerSent,
  nextQueuedSteer,
  parseGenerateImageCard,
  parsePresentFileCard,
  parseRichToolCard,
  parseSaveArtifactCard,
  parseShowWidgetCard,
  parseSubagentCard,
  removeSteer,
  type PendingSteerItem,
} from '../renderer/src/lib/streamSteerAndRetry'

function ev(
  type: AgentEvent['type'],
  data: Record<string, unknown>,
  extra?: Partial<AgentEvent>,
): AgentEvent {
  return {
    type,
    data,
    timestamp: '2026-12-15T10:00:00Z',
    agent_id: null,
    agent_name: null,
    run_id: 'run-1',
    ...extra,
  }
}

function toolResult(toolName: string, text: string, isError = false): ToolResultMessage {
  return {
    id: 'tr-1',
    role: 'tool_result',
    tool_call_id: 'tc-1',
    tool_name: toolName,
    is_error: isError,
    content: [{ type: 'text', text }],
  }
}

describe('Pending steer queue helpers', () => {
  it('enqueues trimmed steers, ignores empty input, and deduplicates by id', () => {
    let q: PendingSteerItem[] = []
    q = enqueueSteer(q, '   ')
    expect(q).toEqual([])

    q = enqueueSteer(q, '  Focus on unit tests  ', { id: 's1', createdAt: 1000 })
    q = enqueueSteer(q, 'Duplicate id', { id: 's1', createdAt: 1001 })
    q = enqueueSteer(q, 'Check edge cases', { id: 's2', createdAt: 2000 })

    expect(q).toEqual([
      { id: 's1', content: 'Focus on unit tests', createdAt: 1000, status: 'queued' },
      { id: 's2', content: 'Check edge cases', createdAt: 2000, status: 'queued' },
    ])
  })

  it('transitions queued -> sending -> error -> sending -> sent and blocks concurrent sends', () => {
    let q = enqueueSteer([], 'First steer', { id: 's1', createdAt: 100 })
    q = enqueueSteer(q, 'Second steer', { id: 's2', createdAt: 200 })

    expect(nextQueuedSteer(q)?.id).toBe('s1')

    q = markSteerSending(q, 's1')
    expect(q[0].status).toBe('sending')
    expect(nextQueuedSteer(q)).toBeNull()

    q = markSteerError(q, 's1', 'Network timeout')
    expect(q[0]).toMatchObject({ id: 's1', status: 'error', error: 'Network timeout' })
    expect(nextQueuedSteer(q)?.id).toBe('s2')

    q = markSteerSending(q, 's1')
    expect(q[0].status).toBe('sending')
    expect(q[0].error).toBeUndefined()

    q = markSteerSent(q, 's1')
    expect(q.map((item) => item.id)).toEqual(['s2'])
  })

  it('acknowledges steers by content match and removes by id', () => {
    let q = enqueueSteer([], 'Use TypeScript strict mode', { id: 'local-1', createdAt: 1 })
    q = enqueueSteer(q, 'Keep diff small', { id: 'local-2', createdAt: 2 })

    // Matches when SSE injected_message echoes content with a server-side steer_id.
    q = markSteerSent(q, { id: 'server-steer-99', content: 'Use TypeScript strict mode' })
    expect(q.map((item) => item.id)).toEqual(['local-2'])

    const sameRef = removeSteer(q, 'non-existent')
    expect(sameRef).toBe(q)

    q = removeSteer(q, 'local-2')
    expect(q).toEqual([])
  })
})

describe('Retry and failover banner parsing', () => {
  it('extracts model_retry events with normalized attempt and wait_s', () => {
    const retry = extractRetryBanner(
      ev('model_retry', {
        model_ref: 'anthropic/claude-sonnet-4',
        reason: '429 rate_limit_error',
        attempt: 2,
        wait_s: 3.5,
      }),
      5000,
    )
    expect(retry).toEqual({
      modelRef: 'anthropic/claude-sonnet-4',
      reason: '429 rate_limit_error',
      attempt: 2,
      waitSeconds: 3.5,
      receivedAt: 5000,
    })
    expect(extractRetryBanner(ev('text_delta', { content: 'hi' }))).toBeNull()
  })

  it('extracts model_failover events for both switched and exhausted legs', () => {
    const switched = extractFailoverBanner(
      ev(
        'model_failover',
        {
          failed_ref: 'openai/gpt-5',
          next_ref: 'anthropic/claude-sonnet-4',
          reason: '503 upstream unavailable',
        },
        { event_id: 'evt-1' },
      ),
      6000,
    )
    expect(switched).toEqual({
      id: 'evt-1',
      failedRef: 'openai/gpt-5',
      nextRef: 'anthropic/claude-sonnet-4',
      reason: '503 upstream unavailable',
      exhausted: false,
      receivedAt: 6000,
    })

    const exhausted = extractFailoverBanner(
      ev(
        'model_failover',
        {
          failed_ref: 'anthropic/claude-sonnet-4',
          next_ref: null,
          reason: 'All fallback legs failed',
        },
        { event_id: 'evt-2' },
      ),
      7000,
    )
    expect(exhausted).toEqual({
      id: 'evt-2',
      failedRef: 'anthropic/claude-sonnet-4',
      nextRef: null,
      reason: 'All fallback legs failed',
      exhausted: true,
      receivedAt: 7000,
    })
  })

  it('applies banner lifecycle: retry replaced, failover clears retry, tokens clear retry', () => {
    let state = EMPTY_STREAM_BANNER_STATE
    state = applyBannerEvent(
      state,
      ev('model_retry', { model_ref: 'm1', reason: 'timeout', attempt: 1, wait_s: 2 }),
      100,
    )
    expect(state.retry?.attempt).toBe(1)

    state = applyBannerEvent(
      state,
      ev('model_retry', { model_ref: 'm1', reason: 'timeout', attempt: 2, wait_s: 4 }),
      200,
    )
    expect(state.retry?.attempt).toBe(2)

    state = applyBannerEvent(
      state,
      ev(
        'model_failover',
        { failed_ref: 'm1', next_ref: 'm2', reason: 'exhausted retries' },
        { event_id: 'fo-1' },
      ),
      300,
    )
    expect(state.retry).toBeNull()
    expect(state.failovers).toHaveLength(1)

    // Duplicate event_id is ignored
    state = applyBannerEvent(
      state,
      ev(
        'model_failover',
        { failed_ref: 'm1', next_ref: 'm2', reason: 'exhausted retries' },
        { event_id: 'fo-1' },
      ),
      301,
    )
    expect(state.failovers).toHaveLength(1)

    // Subsequent retry is cleared when text_delta starts streaming, failover stays visible
    state = applyBannerEvent(
      state,
      ev('model_retry', { model_ref: 'm2', reason: '502', attempt: 1, wait_s: 1 }),
      400,
    )
    expect(state.retry).not.toBeNull()
    state = applyBannerEvent(state, ev('text_delta', { content: 'Hello' }), 500)
    expect(state.retry).toBeNull()
    expect(state.failovers).toHaveLength(1)
  })
})

describe('Rich tool card detection and parsing', () => {
  it('identifies the five rich tool card names accurately', () => {
    expect(isRichToolCard('subagent')).toBe(true)
    expect(isRichToolCard('save_artifact')).toBe(true)
    expect(isRichToolCard('generate_image')).toBe(true)
    expect(isRichToolCard('present_file')).toBe(true)
    expect(isRichToolCard('show_widget')).toBe(true)
    expect(isRichToolCard('bash')).toBe(false)
    expect(isRichToolCard('write_todos')).toBe(false)
  })

  it('parses subagent running, done, and error states', () => {
    const running = parseSubagentCard(
      { name: 'Researcher', role: 'analyst', task: 'Audit auth middleware' },
      null,
      { running: true },
    )
    expect(running).toEqual({
      kind: 'subagent',
      name: 'Researcher',
      role: 'analyst',
      task: 'Audit auth middleware',
      status: 'running',
      resultSummary: '',
    })

    const done = parseSubagentCard(
      { name: 'Researcher', role: 'analyst', task: 'Audit auth middleware' },
      toolResult('subagent', JSON.stringify({ summary: 'Found 2 issues in CSRF guard.' })),
    )
    expect(done.status).toBe('done')
    expect(done.resultSummary).toBe('Found 2 issues in CSRF guard.')

    const failed = parseSubagentCard(
      { name: 'Researcher', task: 'Audit' },
      toolResult('subagent', 'Subagent timed out', true),
    )
    expect(failed.status).toBe('error')
    expect(failed.resultSummary).toBe('Subagent timed out')
  })

  it('parses save_artifact metadata from tool result JSON', () => {
    const parsed = parseSaveArtifactCard(
      { name: 'Fallback Name' },
      toolResult(
        'save_artifact',
        JSON.stringify({
          artifact: {
            id: 'art-42',
            conversation_id: 'conv-7',
            name: 'Architecture RFC',
            artifact_type: 'markdown',
            version: 2,
            mime_type: 'text/markdown',
            entry_file: 'rfc.md',
          },
        }),
      ),
    )
    expect(parsed).toEqual({
      kind: 'save_artifact',
      artifactId: 'art-42',
      conversationId: 'conv-7',
      title: 'Architecture RFC',
      artifactType: 'markdown',
      version: 2,
      mimeType: 'text/markdown',
      entryFile: 'rfc.md',
      status: 'done',
      errorMessage: null,
    })
  })

  it('parses generate_image and builds workspace-scoped Bearer preview path', () => {
    const parsed = parseGenerateImageCard(
      { prompt: 'Minimalist monochrome studio desk' },
      toolResult(
        'generate_image',
        JSON.stringify({
          artifact: {
            id: 'img-1',
            conversation_id: 'conv-9',
            name: 'desk.png',
            artifact_type: 'image',
            version: 1,
            entry_file: 'desk.png',
          },
        }),
      ),
      { workspaceId: 'ws-3' },
    )
    expect(parsed.status).toBe('done')
    expect(parsed.artifactId).toBe('img-1')
    expect(parsed.previewPath).toBe(
      '/api/v1/ws/ws-3/conversations/conv-9/artifacts/img-1/preview/v1/desk.png',
    )
  })

  it('parses present_file metadata and flags missing presented_file payload as error', () => {
    const ok = parsePresentFileCard(
      { path: '/workspace/report.pdf', caption: 'Q4 Summary' },
      toolResult(
        'present_file',
        JSON.stringify({
          presented_file: {
            id: 'pf-1',
            conversation_id: 'conv-2',
            filename: 'report.pdf',
            mime_type: 'application/pdf',
            size_bytes: 20480,
            kind: 'document',
            caption: 'Q4 Financial Summary',
          },
        }),
      ),
      { workspaceId: 'ws-1' },
    )
    expect(ok).toMatchObject({
      kind: 'present_file',
      fileId: 'pf-1',
      filename: 'report.pdf',
      sizeBytes: 20480,
      caption: 'Q4 Financial Summary',
      contentPath: '/api/v1/ws/ws-1/conversations/conv-2/presented-files/pf-1/content',
      status: 'done',
      errorMessage: null,
    })

    const err = parsePresentFileCard(
      { path: '/missing.txt' },
      toolResult('present_file', 'File not found'),
    )
    expect(err.status).toBe('error')
    expect(err.errorMessage).toBe('File not found')
  })

  it('parses show_widget complete and streaming partial JSON arguments', () => {
    const complete = parseRichToolCard('show_widget', {
      title: 'Latency Chart',
      widget_code: '<div>P95: 42ms</div>',
      width: 480,
      height: 240,
    })
    expect(complete).toEqual({
      kind: 'show_widget',
      title: 'Latency Chart',
      widgetCode: '<div>P95: 42ms</div>',
      width: 480,
      height: 240,
      isStreaming: false,
      status: 'done',
      errorMessage: null,
    })

    const partialJson = '{"title":"Live Counter","widget_code":"<div>Count: 1'
    expect(extractPartialJsonString(partialJson, 'title')).toBe('Live Counter')
    const streaming = parseShowWidgetCard(partialJson, null, { running: true })
    expect(streaming.title).toBe('Live Counter')
    expect(streaming.widgetCode).toBe('<div>Count: 1')
    expect(streaming.isStreaming).toBe(true)
    expect(streaming.status).toBe('running')
  })
})
