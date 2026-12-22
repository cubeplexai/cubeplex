import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CheckpointManager } from '../electron/bridge/checkpointManager'
import { FsRunner } from '../electron/bridge/fsRunner'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import {
  POLICY_CHECKPOINT_IPC_CHANNELS,
  registerPolicyAndCheckpointIpc,
  type IpcMainLike,
} from '../electron/main/policyCheckpointIpc'

const tempDirs: string[] = []

function makeTempDir(prefix = 'cubeplex-cp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('CheckpointManager & FsRunner rollback integration', () => {
  it('records checkpoints before write_bytes and delete, and restores modified, created, and deleted files', async () => {
    const dataDir = makeTempDir('cubeplex-cp-data-')
    const workspace = makeTempDir('cubeplex-cp-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.setApprovalMode('full_auto')
    engine.addRoot(workspace)

    const manager = new CheckpointManager(engine, { dataDir })
    const fsRunner = new FsRunner(engine, { checkpointManager: manager })

    // 1. Modify an existing file and restore its previous contents.
    const existingFile = path.join(workspace, 'hello.txt')
    fs.writeFileSync(existingFile, 'original content', 'utf-8')

    await fsRunner.handle('write_bytes', {
      path: existingFile,
      content_b64: Buffer.from('updated content', 'utf-8').toString('base64'),
      conversation_id: 'conv-1',
    })
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe('updated content')

    const list1 = manager.listCheckpoints({ path: existingFile, conversationId: 'conv-1' })
    expect(list1).toHaveLength(1)
    expect(list1[0].existedBefore).toBe(true)
    expect(list1[0].operation).toBe('write_bytes')
    expect(list1[0].backupPath).toBeTruthy()

    const restoreRes = await manager.restoreCheckpoint(list1[0].id)
    expect(restoreRes.restored).toBe(true)
    expect(restoreRes.action).toBe('restored')
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe('original content')

    // 2. Create a brand-new file and restore (should delete the newly-created file).
    const newFile = path.join(workspace, 'created.txt')
    await fsRunner.handle('write_bytes', {
      path: newFile,
      content_b64: Buffer.from('brand new', 'utf-8').toString('base64'),
      conversation_id: 'conv-2',
    })
    expect(fs.existsSync(newFile)).toBe(true)

    const newFileCps = manager.listCheckpoints({ path: newFile })
    expect(newFileCps).toHaveLength(1)
    expect(newFileCps[0].existedBefore).toBe(false)
    expect(newFileCps[0].backupPath).toBeNull()

    const deleteRollback = await manager.restoreCheckpoint(newFileCps[0].id)
    expect(deleteRollback.action).toBe('deleted')
    expect(fs.existsSync(newFile)).toBe(false)

    // 3. Delete an existing file via FsRunner and restore it from checkpoint.
    await fsRunner.handle('delete', { path: existingFile, conversation_id: 'conv-1' })
    expect(fs.existsSync(existingFile)).toBe(false)

    const deleteCp = manager.getLatestCheckpointForPath(existingFile)
    expect(deleteCp?.operation).toBe('delete')
    expect(deleteCp?.existedBefore).toBe(true)

    const restoredDeleted = await manager.restoreCheckpoint(deleteCp!.id)
    expect(restoredDeleted.action).toBe('restored')
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe('original content')
  })

  it('enforces maxSnapshotBytes and FIFO maxCheckpoints pruning', async () => {
    const dataDir = makeTempDir('cubeplex-cp-data-')
    const workspace = makeTempDir('cubeplex-cp-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)

    const manager = new CheckpointManager(engine, {
      dataDir,
      maxSnapshotBytes: 32,
      maxCheckpoints: 3,
    })

    // Oversized file (>32 bytes) is skipped safely.
    const bigFile = path.join(workspace, 'big.bin')
    fs.writeFileSync(bigFile, Buffer.alloc(64, 0x41))
    const skipped = await manager.recordBeforeMutation({
      path: bigFile,
      operation: 'write_bytes',
    })
    expect(skipped).toBeNull()

    // Record 5 small checkpoints; only newest 3 survive and oldest blobs are deleted.
    const createdIds: Array<{ id: string; backupPath: string | null }> = []
    for (let i = 0; i < 5; i += 1) {
      const f = path.join(workspace, `f-${i}.txt`)
      fs.writeFileSync(f, `v${i}`, 'utf-8')
      const cp = await manager.recordBeforeMutation({ path: f, operation: 'write_bytes' })
      expect(cp).not.toBeNull()
      createdIds.push({ id: cp!.id, backupPath: cp!.backupPath })
    }

    const remaining = manager.listCheckpoints()
    expect(remaining).toHaveLength(3)
    expect(remaining.map((c) => c.id)).toEqual([
      createdIds[4].id,
      createdIds[3].id,
      createdIds[2].id,
    ])
    expect(fs.existsSync(createdIds[0].backupPath!)).toBe(false)
    expect(fs.existsSync(createdIds[1].backupPath!)).toBe(false)
    expect(fs.existsSync(createdIds[4].backupPath!)).toBe(true)

    // Reloading from disk preserves remaining checkpoints.
    const reloaded = new CheckpointManager(engine, { dataDir, maxCheckpoints: 3 })
    expect(reloaded.listCheckpoints().map((c) => c.id)).toEqual(remaining.map((c) => c.id))
  })

  it('blocks restoreCheckpoint if root was revoked or kill switch is active', async () => {
    const dataDir = makeTempDir('cubeplex-cp-data-')
    const workspace = makeTempDir('cubeplex-cp-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    const root = engine.addRoot(workspace)
    const manager = new CheckpointManager(engine, { dataDir })

    const target = path.join(workspace, 'doc.md')
    fs.writeFileSync(target, 'v1', 'utf-8')
    const cp = await manager.recordBeforeMutation({ path: target, operation: 'write_bytes' })
    expect(cp).not.toBeNull()
    fs.writeFileSync(target, 'v2', 'utf-8')

    // Kill switch blocks restore.
    engine.activateKillSwitch()
    await expect(manager.restoreCheckpoint(cp!.id)).rejects.toThrow(/kill switch/i)
    engine.resetKillSwitch()

    // Revoking authorized root blocks restore.
    engine.removeRoot(root.id)
    await expect(manager.restoreCheckpoint(cp!.id)).rejects.toThrow(/outside authorized folders/i)
    expect(fs.readFileSync(target, 'utf-8')).toBe('v2')
  })

  it('supports IPC revert-file and restore-checkpoint helpers', async () => {
    const dataDir = makeTempDir('cubeplex-cp-ipc-data-')
    const workspace = makeTempDir('cubeplex-cp-ipc-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)
    const manager = new CheckpointManager(engine, { dataDir })

    const target = path.join(workspace, 'app.ts')
    fs.writeFileSync(target, 'const a = 1\n', 'utf-8')
    await manager.recordBeforeMutation({ path: target, operation: 'write_bytes' })
    fs.writeFileSync(target, 'const a = 2\n', 'utf-8')

    const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>()
    const fakeIpc: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener)
      },
    }
    let emitted = 0
    registerPolicyAndCheckpointIpc({
      ipcMain: fakeIpc,
      policy: engine,
      checkpointManager: manager,
      emitBridgeState: () => {
        emitted += 1
      },
    })

    const revertFile = handlers.get(POLICY_CHECKPOINT_IPC_CHANNELS.revertFile)!
    const res = (await revertFile(null, target)) as { restored: boolean; action: string }
    expect(res.restored).toBe(true)
    expect(res.action).toBe('restored')
    expect(fs.readFileSync(target, 'utf-8')).toBe('const a = 1\n')
    expect(emitted).toBe(1)
  })
})
