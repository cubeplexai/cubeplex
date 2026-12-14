import { describe, expect, it } from 'vitest'
import type { AgentEvent, Message } from '@cubeplex/core'
import {
  applyStreamEvent,
  isActiveRunReconnectable,
  parseTodosFromArgs,
} from '../renderer/src/lib/streamReducer'

function ev(type: AgentEvent['type'], data: Record<string, unknown>, runId = 'run-1'): AgentEvent {
  return {
    type,
    data,
    timestamp: '2026-12-14T00:00:00Z',
    agent_id: null,
    agent_name: null,
    run_id: runId,
  }
}

describe('streamReducer', () => {
  it('accumulates reasoning, finalizes duration on text_delta, and handles tool calls + results', () => {
    let msgs: Message[] = []
    msgs = applyStreamEvent(msgs, 'a1', ev('reasoning', { content: 'Step 1. ' }), 1000).messages
    msgs = applyStreamEvent(msgs, 'a1', ev('reasoning', { content: 'Step 2.' }), 1500).messages
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call_delta', { tool_call_id: 'tc1', name: 'bash', args_delta: '{"cmd":', index: 0 }),
      2000,
    ).messages
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call', { tool_call_id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } }),
      2100,
    ).messages
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_result', { tool_call_id: 'tc1', tool_name: 'bash', content: 'README.md' }),
      2200,
    ).messages
    msgs = applyStreamEvent(msgs, 'a1', ev('text_delta', { content: 'Done!' }), 2300).messages

    expect(msgs).toHaveLength(2)
    const assistant = msgs[0]
    expect(assistant.role).toBe('assistant')
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: 'Step 1. Step 2.', started_at: 1000, duration_ms: 1000 },
      { type: 'tool_call', id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } },
      { type: 'text', text: 'Done!' },
    ])
    const toolResult = msgs[1]
    expect(toolResult.role).toBe('tool_result')
    if (toolResult.role === 'tool_result') {
      expect(toolResult.tool_call_id).toBe('tc1')
      expect(toolResult.content[0]).toEqual({ type: 'text', text: 'README.md' })
    }
  })

  it('extracts write_todos into side effects', () => {
    const res = applyStreamEvent(
      [],
      'a1',
      ev('tool_call', {
        tool_call_id: 'tc-todo',
        name: 'write_todos',
        arguments: {
          todos: [
            { id: '1', description: 'Inspect code', status: 'completed' },
            { id: '2', description: 'Fix bug', status: 'in_progress' },
          ],
        },
      }),
    )
    expect(res.effects.todos).toEqual([
      { id: '1', description: 'Inspect code', status: 'completed' },
      { id: '2', description: 'Fix bug', status: 'in_progress' },
    ])
  })

  it('handles ask_user and sandbox_confirm HITL lifecycle', () => {
    const askReq = applyStreamEvent(
      [],
      'a1',
      ev('ask_user_request', {
        question_id: 'q1',
        questions: [
          { key: 'env', prompt: 'Which env?', options: null, multi_select: false, required: true },
        ],
        timeout_seconds: 300,
      }),
    )
    expect(askReq.effects.pendingHitl?.kind).toBe('ask_user')
    expect(askReq.effects.pendingHitl?.question_id).toBe('q1')

    const askDone = applyStreamEvent([], 'a1', ev('ask_user_resolved', { question_id: 'q1' }))
    expect(askDone.effects.pendingHitl).toBeNull()
    expect(askDone.effects.clearPendingHitlQuestionId).toBe('q1')

    const confirmReq = applyStreamEvent(
      [],
      'a1',
      ev('sandbox_confirm_request', {
        question_id: 'q2',
        tool_call_id: 'tc9',
        command: 'rm -rf /tmp/foo',
        matched_pattern: 'rm -rf',
        timeout_seconds: 60,
      }),
    )
    expect(confirmReq.effects.pendingHitl?.kind).toBe('sandbox_confirm')
  })

  it('extracts usage summary and identifies reconnectable active runs', () => {
    const res = applyStreamEvent(
      [],
      'a1',
      ev('usage', {
        usage: {
          turn: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          },
          session: {
            total_input_tokens: 100,
            total_output_tokens: 50,
            total_cache_read_tokens: 0,
            total_cache_write_tokens: 0,
          },
          context_window: 200000,
          context_tokens: 150,
        },
      }),
    )
    expect(res.effects.usage?.context_window).toBe(200000)
    expect(isActiveRunReconnectable('running')).toBe(true)
    expect(isActiveRunReconnectable('waiting_hitl')).toBe(true)
    expect(isActiveRunReconnectable('completed')).toBe(false)
    expect(isActiveRunReconnectable('failed')).toBe(false)
    expect(parseTodosFromArgs({})).toBeNull()
  })
})
