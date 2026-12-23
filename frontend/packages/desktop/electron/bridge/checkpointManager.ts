import crypto from 'node:crypto'
import fsSync, { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isContainedIn, resolveCanonicalPath, type PolicyEngine } from './policyEngine'

const DEFAULT_MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_CHECKPOINTS = 200

export type CheckpointOperation = 'write_bytes' | 'delete'

export interface FileCheckpoint {
  id: string
  path: string
  existedBefore: boolean
  backupPath: string | null
  createdAt: string
  operation: CheckpointOperation
  conversationId?: string
  sizeBytes?: number
  mode?: number
}

export interface CheckpointFilter {
  path?: string
  conversationId?: string
}

export interface CheckpointRestoreResult {
  restored: boolean
  checkpointId: string
  path: string
  action: 'restored' | 'deleted'
}

export interface CheckpointManagerOptions {
  dataDir: string
  maxSnapshotBytes?: number
  maxCheckpoints?: number
  platform?: NodeJS.Platform
}

function normalizePathKey(p: string, platform: NodeJS.Platform): string {
  let resolved: string
  try {
    resolved = resolveCanonicalPath(p)
  } catch {
    resolved = path.resolve(p)
  }
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved
}

export class CheckpointManager {
  private readonly policy: PolicyEngine
  private readonly checkpointsDir: string
  private readonly blobsDir: string
  private readonly indexPath: string
  private readonly maxSnapshotBytes: number
  private readonly maxCheckpoints: number
  private readonly platform: NodeJS.Platform
  private checkpoints: FileCheckpoint[] = []
  private mutexTail: Promise<void> = Promise.resolve()

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail
    let release!: () => void
    this.mutexTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  constructor(policy: PolicyEngine, opts: CheckpointManagerOptions) {
    this.policy = policy
    this.checkpointsDir = path.join(opts.dataDir, 'checkpoints')
    this.blobsDir = path.join(this.checkpointsDir, 'blobs')
    this.indexPath = path.join(this.checkpointsDir, 'index.json')
    this.maxSnapshotBytes = opts.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
    this.maxCheckpoints = opts.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS
    this.platform = opts.platform ?? process.platform
    this.checkpoints = this.loadIndex()
  }

  private loadIndex(): FileCheckpoint[] {
    try {
      const raw = fsSync.readFileSync(this.indexPath, 'utf-8')
      const parsed = JSON.parse(raw) as FileCheckpoint[]
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (cp) =>
            typeof cp?.id === 'string' &&
            typeof cp?.path === 'string' &&
            typeof cp?.existedBefore === 'boolean' &&
            (cp?.backupPath === null || typeof cp?.backupPath === 'string') &&
            typeof cp?.createdAt === 'string' &&
            (cp?.operation === 'write_bytes' || cp?.operation === 'delete'),
        )
      }
    } catch {
      // First run or missing index.
    }
    return []
  }

  private async saveIndex(): Promise<void> {
    await fs.mkdir(this.checkpointsDir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.indexPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    try {
      await fs.writeFile(tmpPath, JSON.stringify(this.checkpoints, null, 2), { mode: 0o600 })
      await fs.rename(tmpPath, this.indexPath)
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }

  private async readBoundedRegularFile(filePath: string): Promise<Buffer | null> {
    const openFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    const fh = await fs.open(filePath, openFlags)
    try {
      const st = await fh.stat()
      if (!st.isFile()) return null
      if (st.size > this.maxSnapshotBytes) return null

      const chunks: Buffer[] = []
      let total = 0
      const chunkSize = 64 * 1024
      while (true) {
        const remainingPlusOne = this.maxSnapshotBytes - total + 1
        const toRead = Math.min(chunkSize, remainingPlusOne)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await fh.read(buf, 0, toRead, null)
        if (bytesRead === 0) break
        total += bytesRead
        if (total > this.maxSnapshotBytes) return null
        chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
      }
      return Buffer.concat(chunks, total)
    } finally {
      await fh.close()
    }
  }

  private async pruneOverflow(): Promise<void> {
    while (this.checkpoints.length > this.maxCheckpoints) {
      const oldest = this.checkpoints.pop()
      if (oldest?.backupPath) {
        try {
          await fs.rm(oldest.backupPath, { force: true })
        } catch {
          // Best-effort cleanup of pruned snapshot blob.
        }
      }
    }
  }

  async recordBeforeMutation(opts: {
    path: string
    operation: CheckpointOperation
    conversationId?: string
  }): Promise<FileCheckpoint | null> {
    return this.withLock(async () => {
      const decision = this.policy.evaluatePath(opts.path, 'L1')
      if (!decision.allowed || !decision.canonicalPath) {
        return null
      }
      const canonical = decision.canonicalPath

      let existedBefore = false
      let backupPath: string | null = null
      let sizeBytes = 0
      let mode: number | undefined
      const id = `cp-${crypto.randomBytes(8).toString('hex')}`

      try {
        const lst = await fs.lstat(canonical)
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return null
        }
        existedBefore = true
        mode = lst.mode & 0o777
        if (lst.size > this.maxSnapshotBytes) {
          return null
        }
        const data = await this.readBoundedRegularFile(canonical)
        if (data === null) {
          return null
        }
        await fs.mkdir(this.blobsDir, { recursive: true, mode: 0o700 })
        backupPath = path.join(this.blobsDir, `${id}.bak`)
        await fs.writeFile(backupPath, data, { mode: 0o600 })
        sizeBytes = data.length
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err
        }
        if (opts.operation === 'delete') {
          return null
        }
        existedBefore = false
      }

      const record: FileCheckpoint = {
        id,
        path: canonical,
        existedBefore,
        backupPath,
        createdAt: new Date().toISOString(),
        operation: opts.operation,
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
        sizeBytes,
        ...(mode !== undefined ? { mode } : {}),
      }

      this.checkpoints.unshift(record)
      await this.pruneOverflow()
      await this.saveIndex()
      return { ...record }
    })
  }

  listCheckpoints(filter?: CheckpointFilter): FileCheckpoint[] {
    const pathKey = filter?.path ? normalizePathKey(filter.path, this.platform) : null
    const convId = filter?.conversationId ?? null

    return this.checkpoints
      .filter((cp) => {
        if (convId && cp.conversationId !== convId) return false
        if (pathKey && normalizePathKey(cp.path, this.platform) !== pathKey) return false
        return true
      })
      .map((cp) => ({ ...cp }))
  }

  getLatestCheckpointForPath(filePath: string): FileCheckpoint | null {
    const matches = this.listCheckpoints({ path: filePath })
    return matches[0] ?? null
  }

  async restoreCheckpoint(checkpointId: string): Promise<CheckpointRestoreResult> {
    return this.withLock(async () => {
      const cp = this.checkpoints.find((entry) => entry.id === checkpointId)
      if (!cp) {
        throw new Error(`Checkpoint not found: ${checkpointId}`)
      }

      const decision = this.policy.evaluatePath(cp.path, 'L1')
      if (!decision.allowed || !decision.canonicalPath) {
        throw new Error(decision.reason ?? 'Checkpoint target path is not allowed by local policy')
      }
      const canonical = decision.canonicalPath

      try {
        const lst = await fs.lstat(canonical)
        if (lst.isSymbolicLink()) {
          throw new Error('Cannot restore checkpoint onto a symbolic link')
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err
        }
      }

      if (cp.existedBefore) {
        if (!cp.backupPath) {
          throw new Error(`Checkpoint backup path is missing for ${checkpointId}`)
        }
        const canonicalBlobsDir = resolveCanonicalPath(this.blobsDir)
        const canonicalBackup = resolveCanonicalPath(cp.backupPath)
        if (!isContainedIn(canonicalBackup, canonicalBlobsDir, this.platform)) {
          throw new Error('Checkpoint backup path is outside managed checkpoint storage')
        }
        const data = await fs.readFile(canonicalBackup)
        await fs.mkdir(path.dirname(canonical), { recursive: true })
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          (fsConstants.O_NOFOLLOW ?? 0)
        const restoreMode = cp.mode ?? 0o644
        const fh = await fs.open(canonical, flags, restoreMode)
        try {
          await fh.writeFile(data)
          if (this.platform !== 'win32' && cp.mode !== undefined) {
            await fh.chmod(cp.mode)
          }
        } finally {
          await fh.close()
        }
        return {
          restored: true,
          checkpointId: cp.id,
          path: canonical,
          action: 'restored',
        }
      }

      try {
        const lst = await fs.lstat(canonical)
        if (lst.isSymbolicLink()) {
          throw new Error('Cannot delete symbolic link during checkpoint restore')
        }
        if (lst.isFile()) {
          await fs.unlink(canonical)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err
        }
      }
      return {
        restored: true,
        checkpointId: cp.id,
        path: canonical,
        action: 'deleted',
      }
    })
  }
}
