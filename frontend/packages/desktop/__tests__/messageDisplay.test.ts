import { describe, expect, it } from 'vitest'
import type { Message } from '@cubeplex/core'
import {
  backgroundResultFromMessage,
  foldDesktopToolActivity,
  groupDesktopMessages,
} from '../renderer/src/lib/messageDisplay'

describe('desktop messageDisplay', () => {
  it('folds consecutive assistant messages of the same run into one turn with combined copy text', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Check repo' }], timestamp: 100 },
      {
        id: 'a1',
        role: 'assistant',
        run_id: 'run_1',
        content: [
          { type: 'thinking', thinking: 'Checking files' },
          { type: 'text', text: 'Let me inspect.' },
          { type: 'tool_call', id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } },
        ],
        timestamp: 101,
      },
      {
        id: 'tr1',
        role: 'tool_result',
        tool_call_id: 'tc1',
        tool_name: 'read_file',
        content: [{ type: 'text', text: 'file contents' }],
        timestamp: 102,
      },
      {
        id: 'a2',
        role: 'assistant',
        run_id: 'run_1',
        model_id: 'claude-sonnet',
        content: [{ type: 'text', text: 'All looks good.' }],
        timestamp: 103,
      },
    ]

    const rows = groupDesktopMessages(messages)
    expect(rows).toHaveLength(2)
    expect(rows[0].kind).toBe('user')
    expect(rows[1].kind).toBe('assistant-turn')
    if (rows[1].kind === 'assistant-turn') {
      expect(rows[1].messages).toHaveLength(2)
      expect(rows[1].merged.content).toHaveLength(4)
      expect(rows[1].copyText).toBe('Let me inspect.\n\nAll looks good.')
      expect(rows[1].merged.model_id).toBe('claude-sonnet')
    }
  })

  it('routes background task notifications away from human user bubbles', () => {
    const bgMsg: Message = {
      id: 'bg-1',
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            'Background task result:\n' +
            JSON.stringify({
              task_id: 'bt_123',
              task_kind: 'shell',
              reason: 'completed',
              summary: 'Build succeeded in 12s',
              execution_generation: 2,
            }),
        },
      ],
      metadata: { source: 'background_task', notice_id: 'not_1' },
      timestamp: 200,
    }

    const parsed = backgroundResultFromMessage(bgMsg)
    expect(parsed).toMatchObject({
      id: 'not_1',
      task_id: 'bt_123',
      summary: 'Build succeeded in 12s',
      state: 'delivered',
      execution_generation: 2,
    })

    const rows = groupDesktopMessages([bgMsg])
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('background-task')
  })

  it('skips non-compaction synthetic user messages and keeps compaction markers', () => {
    const messages: Message[] = [
      {
        id: 'syn-1',
        role: 'user',
        content: [{ type: 'text', text: 'internal prompt' }],
        metadata: { synthetic: true, synthetic_source: 'system_hint' },
      },
      {
        id: 'cmp-1',
        role: 'user',
        content: [{ type: 'text', text: 'compacted' }],
        metadata: { synthetic: true, synthetic_source: 'compaction' },
      },
    ]

    const rows = groupDesktopMessages(messages)
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('compaction')
  })

  it('folds consecutive thinking and tool calls into one activity group while skipping write_todos', () => {
    const pieces = foldDesktopToolActivity([
      { type: 'thinking', thinking: 'Inspecting repo' },
      { type: 'tool_call', id: 'tc1', name: 'execute', arguments: { description: 'List files' } },
      { type: 'tool_call', id: 'tc_todo', name: 'write_todos', arguments: { todos: [] } },
      { type: 'tool_call', id: 'tc2', name: 'read', arguments: { path: 'README.md' } },
      { type: 'text', text: 'Here is the summary.' },
    ])

    expect(pieces).toHaveLength(2)
    expect(pieces[0].kind).toBe('activity')
    if (pieces[0].kind === 'activity') {
      expect(pieces[0].blocks).toHaveLength(3)
    }
    expect(pieces[1].kind).toBe('block')
  })

  it('does not split an assistant turn or tool call count on mid-run synthetic user rows', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Run checks' }] },
      {
        id: 'a1',
        role: 'assistant',
        run_id: 'run_mid',
        content: [
          { type: 'tool_call', id: 'tc1', name: 'execute', arguments: { description: 'Step 1' } },
        ],
      },
      {
        id: 'syn-mid',
        role: 'user',
        content: [{ type: 'text', text: 'internal reminder' }],
        metadata: { synthetic: true, synthetic_source: 'system_hint' },
      },
      {
        id: 'a2',
        role: 'assistant',
        run_id: 'run_mid',
        content: [
          { type: 'tool_call', id: 'tc2', name: 'execute', arguments: { description: 'Step 2' } },
          { type: 'text', text: 'Finished both steps.' },
        ],
      },
    ]

    const rows = groupDesktopMessages(messages)
    expect(rows).toHaveLength(2)
    expect(rows[1].kind).toBe('assistant-turn')
    if (rows[1].kind === 'assistant-turn') {
      expect(rows[1].isRunAnchor).toBe(true)
      const pieces = foldDesktopToolActivity(rows[1].merged.content)
      expect(pieces).toHaveLength(2)
      expect(pieces[0].kind).toBe('activity')
      if (pieces[0].kind === 'activity') {
        expect(pieces[0].blocks).toHaveLength(2)
      }
    }
  })

  it('marks only the last assistant row of a run as isRunAnchor when split by compaction', () => {
    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        run_id: 'run_split',
        content: [{ type: 'text', text: 'Part 1' }],
      },
      {
        id: 'cmp',
        role: 'user',
        content: [{ type: 'text', text: 'compacted' }],
        metadata: { synthetic: true, synthetic_source: 'compaction' },
      },
      {
        id: 'a2',
        role: 'assistant',
        run_id: 'run_split',
        content: [{ type: 'text', text: 'Part 2' }],
      },
    ]

    const rows = groupDesktopMessages(messages)
    expect(rows).toHaveLength(3)
    expect(rows[0].kind === 'assistant-turn' && rows[0].isRunAnchor).toBe(false)
    expect(rows[2].kind === 'assistant-turn' && rows[2].isRunAnchor).toBe(true)
    if (rows[2].kind === 'assistant-turn') {
      expect(rows[2].copyText).toBe('Part 1\n\nPart 2')
    }
  })
})
