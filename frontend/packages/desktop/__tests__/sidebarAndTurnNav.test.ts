import { describe, expect, it } from 'vitest'
import type { Conversation, Topic } from '@cubeplex/core'
import { buildSidebarEntries } from '../renderer/src/lib/sidebarList'
import { buildTurnNavItems, scrollDeltaForTurn } from '../renderer/src/lib/turnNav'
import type { Message } from '@cubeplex/core'

function makeConv(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
    title: overrides.id,
    is_pinned: false,
    topic_id: null,
    is_group_chat: false,
    created_at: '2026-12-10T00:00:00Z',
    updated_at: '2026-12-10T00:00:00Z',
    model_key: null,
    reasoning: null,
    ...overrides,
  }
}

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: overrides.id,
    sandbox_mode: null,
    max_participants: 10,
    creator_user_id: 'usr_1',
    is_archived: false,
    is_pinned: false,
    created_at: '2026-12-10T00:00:00Z',
    updated_at: '2026-12-10T00:00:00Z',
    last_activity_at: '2026-12-10T00:00:00Z',
    ...overrides,
  }
}

describe('buildSidebarEntries', () => {
  it('separates topics, standalone conversations, and group chats and orders pinned first', () => {
    const topics = [
      makeTopic({ id: 'top_1', title: 'Release', last_activity_at: '2026-12-12T10:00:00Z' }),
      makeTopic({
        id: 'top_pinned',
        title: 'Pinned Topic',
        is_pinned: true,
        last_activity_at: '2026-12-09T10:00:00Z',
      }),
    ]
    const convs = [
      makeConv({ id: 'c_standalone', updated_at: '2026-12-13T10:00:00Z' }),
      makeConv({ id: 'c_group', is_group_chat: true, updated_at: '2026-12-11T10:00:00Z' }),
      makeConv({ id: 'c_in_topic', topic_id: 'top_1', updated_at: '2026-12-12T12:00:00Z' }),
    ]
    const topicConvs = {
      top_1: [
        makeConv({ id: 'c_in_topic_older', topic_id: 'top_1', updated_at: '2026-12-10T08:00:00Z' }),
      ],
    }

    const entries = buildSidebarEntries(topics, convs, topicConvs)
    expect(entries.map((e) => (e.kind === 'topic' ? e.topic.id : e.conversation.id))).toEqual([
      'top_pinned',
      'c_standalone',
      'top_1',
      'c_group',
    ])

    const top1 = entries.find((e) => e.kind === 'topic' && e.topic.id === 'top_1')
    expect(top1?.kind).toBe('topic')
    if (top1?.kind === 'topic') {
      expect(top1.conversations.map((c) => c.id)).toEqual(['c_in_topic', 'c_in_topic_older'])
    }
    expect(entries[3].kind).toBe('group-chat')
  })
})

describe('buildTurnNavItems', () => {
  it('pairs non-synthetic user turns with following assistant replies', () => {
    const messages: Message[] = [
      {
        id: 'u1',
        role: 'user',
        content: [{ type: 'text', text: 'First question' }],
        timestamp: 1,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: 'First answer' }],
        timestamp: 2,
      },
      {
        id: 'u_syn',
        role: 'user',
        content: [{ type: 'text', text: 'Compaction marker' }],
        metadata: { synthetic: true },
        timestamp: 3,
      },
      {
        id: 'u2',
        role: 'user',
        content: [{ type: 'text', text: 'Second question' }],
        timestamp: 4,
      },
      {
        id: 'a2',
        role: 'assistant',
        content: [{ type: 'text', text: 'Second answer' }],
        timestamp: 5,
      },
    ]

    const turns = buildTurnNavItems(messages)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({
      id: 'u1',
      userText: 'First question',
      assistantText: 'First answer',
      messageIds: ['u1', 'a1'],
    })
    expect(turns[1]).toMatchObject({
      id: 'u2',
      userText: 'Second question',
      assistantText: 'Second answer',
      messageIds: ['u2', 'a2'],
    })
  })

  it('centers short turns and aligns tall turns near top of viewport', () => {
    const shortDelta = scrollDeltaForTurn({
      firstTop: 500,
      lastBottom: 700,
      viewTop: 0,
      viewHeight: 600,
    })
    expect(shortDelta).toBe(300)

    const tallDelta = scrollDeltaForTurn({
      firstTop: 500,
      lastBottom: 1500,
      viewTop: 0,
      viewHeight: 600,
    })
    expect(tallDelta).toBe(380)
  })
})
