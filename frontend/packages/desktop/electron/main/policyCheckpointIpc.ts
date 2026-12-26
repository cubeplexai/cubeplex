import type {
  CheckpointFilter,
  CheckpointManager,
  CheckpointRestoreResult,
} from '../bridge/checkpointManager'
import type { PolicyAllowRuleInput, PolicyEngine } from '../bridge/policyEngine'

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export interface RegisterPolicyAndCheckpointIpcOptions {
  ipcMain: IpcMainLike
  policy: PolicyEngine
  checkpointManager: CheckpointManager
  emitBridgeState?: () => void
}

export const POLICY_CHECKPOINT_IPC_CHANNELS = {
  listAllowRules: 'cubeplex:bridge:list-allow-rules',
  addAllowRule: 'cubeplex:bridge:add-allow-rule',
  removeAllowRule: 'cubeplex:bridge:remove-allow-rule',
  listCheckpoints: 'cubeplex:bridge:list-checkpoints',
  restoreCheckpoint: 'cubeplex:bridge:restore-checkpoint',
  revertFile: 'cubeplex:bridge:revert-file',
} as const

export function registerPolicyAndCheckpointIpc({
  ipcMain,
  policy,
  checkpointManager,
  emitBridgeState,
}: RegisterPolicyAndCheckpointIpcOptions): void {
  ipcMain.handle(POLICY_CHECKPOINT_IPC_CHANNELS.listAllowRules, () => policy.listAllowRules())

  ipcMain.handle(POLICY_CHECKPOINT_IPC_CHANNELS.addAllowRule, (_ev, rawRule: unknown) => {
    if (!rawRule || typeof rawRule !== 'object') {
      throw new Error('Invalid allow rule payload')
    }
    const added = policy.addAllowRule(rawRule as PolicyAllowRuleInput)
    emitBridgeState?.()
    return added
  })

  ipcMain.handle(POLICY_CHECKPOINT_IPC_CHANNELS.removeAllowRule, (_ev, ruleId: unknown) => {
    if (typeof ruleId !== 'string' || !ruleId.trim()) return
    policy.removeAllowRule(ruleId)
    emitBridgeState?.()
  })

  ipcMain.handle(POLICY_CHECKPOINT_IPC_CHANNELS.listCheckpoints, (_ev, rawFilter: unknown) => {
    if (!rawFilter || typeof rawFilter !== 'object') {
      return checkpointManager.listCheckpoints()
    }
    const obj = rawFilter as Record<string, unknown>
    const filter: CheckpointFilter = {}
    if (typeof obj.path === 'string' && obj.path.trim()) {
      filter.path = obj.path
    }
    if (typeof obj.conversationId === 'string' && obj.conversationId.trim()) {
      filter.conversationId = obj.conversationId
    }
    return checkpointManager.listCheckpoints(filter)
  })

  ipcMain.handle(
    POLICY_CHECKPOINT_IPC_CHANNELS.restoreCheckpoint,
    async (_ev, checkpointId: unknown): Promise<CheckpointRestoreResult> => {
      if (typeof checkpointId !== 'string' || !checkpointId.trim()) {
        throw new Error('Invalid checkpoint id')
      }
      const result = await checkpointManager.restoreCheckpoint(checkpointId)
      emitBridgeState?.()
      return result
    },
  )

  ipcMain.handle(
    POLICY_CHECKPOINT_IPC_CHANNELS.revertFile,
    async (_ev, filePath: unknown): Promise<CheckpointRestoreResult> => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('Invalid file path')
      }
      const latest = checkpointManager.getLatestCheckpointForPath(filePath)
      if (!latest) {
        throw new Error(`No checkpoint available for file: ${filePath}`)
      }
      const result = await checkpointManager.restoreCheckpoint(latest.id)
      emitBridgeState?.()
      return result
    },
  )
}
