export interface MemoryUpdateItem {
  op: 'save' | 'update'
  memory_id: string
}

export interface MemoryUpdatedPayload {
  conversation_id: string
  run_id: string
  items: MemoryUpdateItem[]
}

export type ConversationRunStatus = 'running' | 'paused_hitl' | 'completed' | 'failed' | 'cancelled'

export interface ConversationRunStatusPayload {
  conversation_id: string
  run_id: string
  status: ConversationRunStatus
}

export interface MemoryUpdatedUserEvent {
  id: string
  type: 'memory_updated'
  workspace_id: string | null
  payload: MemoryUpdatedPayload
  created_at: string
}

export interface ConversationRunStatusUserEvent {
  id: string
  type: 'conversation_run_status'
  workspace_id: string | null
  payload: ConversationRunStatusPayload
  created_at: string
}

export type UserEvent = MemoryUpdatedUserEvent | ConversationRunStatusUserEvent
