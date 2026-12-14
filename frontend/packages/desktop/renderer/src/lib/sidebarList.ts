import type { Conversation, Topic } from '@cubeplex/core'

export type SidebarEntry =
  | { kind: 'conversation'; conversation: Conversation; sortKey: number }
  | { kind: 'group-chat'; conversation: Conversation; sortKey: number }
  | { kind: 'topic'; topic: Topic; conversations: Conversation[]; sortKey: number }

function parseTimestamp(iso?: string | null): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? 0 : parsed
}

/**
 * Build a unified sidebar list aligned with Web's Sidebar:
 * - Standalone conversations (`topic_id == null`) appear at top level, distinguishing
 *   direct chats and group chats (`is_group_chat`).
 * - Conversations belonging to a known topic are grouped under that Topic node,
 *   merged with full per-topic history loaded via `getTopic`.
 * - Entries are ordered with pinned items first, then most-recent activity.
 */
export function buildSidebarEntries(
  topics: readonly Topic[],
  conversations: readonly Conversation[],
  topicConversations: Readonly<Record<string, readonly Conversation[]>>,
): SidebarEntry[] {
  const knownTopicIds = new Set(topics.map((t) => t.id))
  const byTopic = new Map<string, Conversation[]>()
  const standalone: Conversation[] = []

  for (const conv of conversations) {
    if (conv.topic_id && knownTopicIds.has(conv.topic_id)) {
      const bucket = byTopic.get(conv.topic_id)
      if (bucket) {
        bucket.push(conv)
      } else {
        byTopic.set(conv.topic_id, [conv])
      }
    } else {
      standalone.push(conv)
    }
  }

  const entries: SidebarEntry[] = []

  for (const conv of standalone) {
    entries.push({
      kind: conv.is_group_chat ? 'group-chat' : 'conversation',
      conversation: conv,
      sortKey: parseTimestamp(conv.updated_at),
    })
  }

  for (const topic of topics) {
    const merged = new Map<string, Conversation>()
    for (const conv of topicConversations[topic.id] ?? []) {
      merged.set(conv.id, conv)
    }
    for (const conv of byTopic.get(topic.id) ?? []) {
      merged.set(conv.id, conv)
    }
    const grouped = [...merged.values()].sort((a, b) => {
      if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1
      return parseTimestamp(b.updated_at) - parseTimestamp(a.updated_at)
    })
    const newestChild = grouped.reduce((max, c) => Math.max(max, parseTimestamp(c.updated_at)), 0)
    const sortKey = Math.max(
      parseTimestamp(topic.last_activity_at),
      parseTimestamp(topic.updated_at),
      newestChild,
    )
    entries.push({
      kind: 'topic',
      topic,
      conversations: grouped,
      sortKey,
    })
  }

  entries.sort((a, b) => {
    const aPinned = a.kind === 'topic' ? a.topic.is_pinned : a.conversation.is_pinned
    const bPinned = b.kind === 'topic' ? b.topic.is_pinned : b.conversation.is_pinned
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    return b.sortKey - a.sortKey
  })

  return entries
}
