import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useAuthStore } from '../../src/stores/authStore'
import { useConversationStore } from '../../src/stores/conversationStore'
import { useMessageStore } from '../../src/stores/messageStore'
import type { MeResult } from '../../src/api/auth'
import type { Conversation } from '../../src/types'

function setUser(id: string | null): void {
  useAuthStore.setState({
    user: id
      ? ({
          id,
          email: `${id}@example.com`,
          display_name: id,
          avatar_url: null,
          avatar_seed: null,
          avatar_kind: null,
          avatar_style: null,
          language: 'en',
          is_verified: true,
        } satisfies MeResult)
      : null,
  })
}

function makeConversation(
  id: string,
  activeRunStatus?: 'running' | 'paused_hitl' | null,
): Conversation {
  const base: Conversation = {
    id,
    title: id,
    is_pinned: false,
    is_group_chat: false,
    created_at: '2026-12-31T00:00:00Z',
    updated_at: '2026-12-31T00:00:00Z',
    model_key: null,
    reasoning: null,
  }
  if (activeRunStatus !== undefined) {
    base.active_run_status = activeRunStatus
  }
  return base
}

describe('messageStore sidebar conversation run status', () => {
  beforeEach(() => {
    localStorage.clear()
    useConversationStore.setState({ conversations: [], activeId: null })
    useMessageStore.getState().__resetUnreadSessionForTests()
    setUser('user_a')
    useMessageStore.setState({
      messages: {},
      streamAgents: {},
      isStreaming: false,
      streamingConversationId: null,
      currentRunId: null,
      runLifecycle: {},
      unreadConversationIds: {},
    })
  })

  afterEach(() => {
    localStorage.clear()
    setUser(null)
  })

  it('keeps background running status when switching to another conversation and marks unread on completion', () => {
    // Conversation A is running; user moves to new conversation B.
    useConversationStore.setState({ activeId: 'cB' })
    useMessageStore.setState({
      isStreaming: true,
      streamingConversationId: 'cB',
      runLifecycle: { cA: 'running', cB: 'running' },
    })

    // A completes on the backend while user is focused on B.
    useMessageStore.getState().applyConversationRunStatusEvent({
      conversation_id: 'cA',
      run_id: 'run_a',
      status: 'completed',
    })

    const state = useMessageStore.getState()
    expect(state.runLifecycle.cA).toBe('idle')
    expect(state.runLifecycle.cB).toBe('running')
    expect(state.unreadConversationIds.cA).toBe(true)
    expect(state.unreadConversationIds.cB).toBeUndefined()
  })

  it('does not mark unread when the currently focused conversation completes via user event', () => {
    useConversationStore.setState({ activeId: 'cA' })
    useMessageStore.setState({
      runLifecycle: { cA: 'running' },
    })

    useMessageStore.getState().applyConversationRunStatusEvent({
      conversation_id: 'cA',
      run_id: 'run_a',
      status: 'completed',
    })

    const state = useMessageStore.getState()
    expect(state.runLifecycle.cA).toBe('idle')
    expect(state.unreadConversationIds.cA).toBeUndefined()
  })

  it('hydrates runLifecycle from conversationStore list updates without clobbering local stream', () => {
    // Local stream is active on cLocal even if server list snapshot lags behind.
    useMessageStore.setState({
      isStreaming: true,
      streamingConversationId: 'cLocal',
      runLifecycle: { cLocal: 'running', cDone: 'running' },
    })

    useConversationStore.setState({
      conversations: [
        makeConversation('cRemote', 'running'),
        makeConversation('cPaused', 'paused_hitl'),
        makeConversation('cDone', null),
        makeConversation('cLocal', null),
        makeConversation('cOmitted'),
      ],
    })

    const { runLifecycle } = useMessageStore.getState()
    expect(runLifecycle.cRemote).toBe('running')
    expect(runLifecycle.cPaused).toBe('paused_hitl')
    expect(runLifecycle.cDone).toBe('idle')
    expect(runLifecycle.cLocal).toBe('running')
    expect(runLifecycle.cOmitted).toBeUndefined()
  })
})
