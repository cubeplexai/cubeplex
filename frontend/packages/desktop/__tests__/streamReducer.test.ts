import { describe, expect, it } from 'vitest'
import type { AgentEvent, Message } from '@cubeplex/core'
import {
  applyInjectedMessageToMessages,
  applyStreamEvent,
  extractStreamEffects,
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
  it('accumulates reasoning, finalizes duration on text_delta, and handles tool calls + results using wire `name`', () => {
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
    // Live backend SSE tool_result emits `name` rather than `tool_name`.
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_result', { tool_call_id: 'tc1', name: 'bash', content: 'README.md' }),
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
      expect(toolResult.tool_name).toBe('bash')
      expect(toolResult.content[0]).toEqual({ type: 'text', text: 'README.md' })
    }
  })

  it('does not collide parallel streaming tool calls sharing the same tool name', () => {
    let msgs: Message[] = []
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call_delta', { tool_call_id: 'tc-1', name: 'bash', args_delta: '{}', index: 0 }),
    ).messages
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call_delta', { tool_call_id: 'tc-2', name: 'bash', args_delta: '{}', index: 1 }),
    ).messages
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call', { tool_call_id: 'tc-2', name: 'bash', arguments: { cmd: 'pwd' } }),
    ).messages

    expect(msgs[0].content).toHaveLength(2)
    expect(msgs[0].content[0].type).toBe('tool_call_streaming')
    expect(msgs[0].content[1]).toEqual({
      type: 'tool_call',
      id: 'tc-2',
      name: 'bash',
      arguments: { cmd: 'pwd' },
    })
  })

  it('extracts write_todos into side effects purely from the event', () => {
    const effects = extractStreamEffects(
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
    expect(effects.todos).toEqual([
      { id: '1', description: 'Inspect code', status: 'completed' },
      { id: '2', description: 'Fix bug', status: 'in_progress' },
    ])
  })

  it('handles ask_user and sandbox_confirm HITL lifecycle including paused done and ask_user tool_result', () => {
    const askReq = extractStreamEffects(
      ev('ask_user_request', {
        question_id: 'q1',
        questions: [
          { key: 'env', prompt: 'Which env?', options: null, multi_select: false, required: true },
        ],
        timeout_seconds: 300,
      }),
    )
    expect(askReq.pendingHitl?.kind).toBe('ask_user')
    expect(askReq.pendingHitl?.question_id).toBe('q1')

    const pausedDone = extractStreamEffects(ev('done', { paused: true }))
    expect(pausedDone.done).toBe(true)
    expect(pausedDone.paused).toBe(true)

    const askToolResult = extractStreamEffects(
      ev('tool_result', { tool_call_id: 'tc-ask', name: 'ask_user', content: 'prod' }),
    )
    expect(askToolResult.pendingHitl).toBeNull()

    const askDone = extractStreamEffects(ev('ask_user_resolved', { question_id: 'q1' }))
    expect(askDone.pendingHitl).toBeNull()
    expect(askDone.clearPendingHitlQuestionId).toBe('q1')

    const confirmReq = extractStreamEffects(
      ev('sandbox_confirm_request', {
        question_id: 'q2',
        tool_call_id: 'tc9',
        command: 'rm -rf /tmp/foo',
        matched_pattern: 'rm -rf',
        timeout_seconds: 60,
      }),
    )
    expect(confirmReq.pendingHitl?.kind).toBe('sandbox_confirm')
  })

  it('extracts DoneEvent.data.usage and treats paused_hitl as not actively streaming', () => {
    const doneEffects = extractStreamEffects(
      ev('done', {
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
    expect(doneEffects.done).toBe(true)
    expect(doneEffects.paused).toBe(false)
    expect(doneEffects.usage?.context_window).toBe(200000)

    expect(isActiveRunReconnectable('running')).toBe(true)
    expect(isActiveRunReconnectable('paused_hitl')).toBe(false)
    expect(isActiveRunReconnectable('waiting_hitl')).toBe(false)
    expect(isActiveRunReconnectable('completed')).toBe(false)
    expect(isActiveRunReconnectable('failed')).toBe(false)
    expect(parseTodosFromArgs({})).toBeNull()
  })

  it('strips unclosed tool_call_streaming blocks on done and error', () => {
    let msgs: Message[] = []
    msgs = applyStreamEvent(
      msgs,
      'a1',
      ev('tool_call_delta', {
        tool_call_id: 'tc-partial',
        name: 'bash',
        args_delta: '{"c',
        index: 0,
      }),
    ).messages
    expect(msgs[0].content).toHaveLength(1)
    msgs = applyStreamEvent(msgs, 'a1', ev('error', { message: 'boom' })).messages
    expect(msgs[0].content).toHaveLength(0)
  })

  it('commits assistant bubble and rotates assistant ID on injected_message', () => {
    let msgs: Message[] = []
    msgs = applyStreamEvent(msgs, 'a1', ev('text_delta', { content: 'Before steer' })).messages
    msgs = applyInjectedMessageToMessages(
      msgs,
      'a1',
      'a2',
      ev('injected_message' as AgentEvent['type'], {
        steer_id: 's-1',
        content: 'Focus on tests',
        sender_user_id: 'u-1',
        sender_display_name: 'Alice',
      }),
      1000,
    )
    expect(msgs).toHaveLength(3)
    expect(msgs[0].id).toBe('a1')
    expect(msgs[1].role).toBe('user')
    expect(msgs[1].metadata?.sender_display_name).toBe('Alice')
    expect(msgs[2].id).toBe('a2')
    msgs = applyStreamEvent(msgs, 'a2', ev('text_delta', { content: 'After steer' })).messages
    expect(msgs[2].content[0]).toEqual({ type: 'text', text: 'After steer' })
  })

  it('deduplicates background notices by notice_id and handles empty steer_id', () => {
    let msgs: Message[] = [
      {
        id: 'existing-1',
        role: 'user',
        content: [{ type: 'text', text: 'Task 1 done' }],
        timestamp: 1000,
        metadata: { notice_id: 'n-1' },
      },
    ]
    // Replay of already-hydrated notice_id should be ignored
    msgs = applyInjectedMessageToMessages(
      msgs,
      'a1',
      'a2',
      ev('injected_message' as AgentEvent['type'], {
        steer_id: '',
        notice_id: 'n-1',
        content: 'Task 1 done',
      }),
      2000,
    )
    expect(msgs).toHaveLength(1)

    // New notice with empty steer_id should use notice_id (not collapse to 'injected-')
    msgs = applyInjectedMessageToMessages(
      msgs,
      'a1',
      'a2',
      ev('injected_message' as AgentEvent['type'], {
        steer_id: '',
        notice_id: 'n-2',
        content: 'Task 2 done',
      }),
      3000,
    )
    expect(msgs).toHaveLength(3)
    expect(msgs[1].id).toBe('injected-n-2')
  })
})
