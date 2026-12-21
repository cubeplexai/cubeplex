import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BridgeRpcError } from './fsRunner'
import { isContainedIn, resolveCanonicalPath, type PolicyEngine } from './policyEngine'
import { isUnsafeWindowsPath } from './windowsUtils'

const META_FILENAME = '.skill-meta.json'
const SEGMENT_RE = /^[A-Za-z0-9._+-]{1,128}$/
const MAX_FILES = 500
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_BYTES = 50 * 1024 * 1024
const MAX_SINGLE_FRAME_BYTES = 2 * 1024 * 1024
const MAX_CHUNK_BYTES = 2 * 1024 * 1024
const RENAME_RETRIES = 4
const RENAME_RETRY_DELAY_MS = 40

interface SkillMeta {
  content_hash: string
  synced_at: string
  files: string[]
}

interface SyncSession {
  syncId: string
  lockKey: string
  targetDir: string
  stagingDir: string
  contentHash: string
  fileSizes: Map<string, number>
  seenLowerPaths: Map<string, string>
  totalBytes: number
}

function validateSegment(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    !SEGMENT_RE.test(value) ||
    value === '.' ||
    value === '..' ||
    isUnsafeWindowsPath(value)
  ) {
    throw new BridgeRpcError('INVALID_PARAMS', `Invalid ${field} segment`)
  }
  return value
}

function validateRelativeSkillFilePath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) {
    throw new BridgeRpcError('INVALID_PARAMS', 'Invalid skill file path')
  }
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new BridgeRpcError('INVALID_PARAMS', `Skill file path must be relative: ${raw}`)
  }
  if (isUnsafeWindowsPath(normalized)) {
    throw new BridgeRpcError('INVALID_PARAMS', `Unsafe Windows skill file path: ${raw}`)
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new BridgeRpcError('INVALID_PARAMS', `Unsafe skill file path: ${raw}`)
  }
  if (segments.length === 1 && segments[0].toLowerCase() === META_FILENAME) {
    throw new BridgeRpcError('INVALID_PARAMS', `Reserved metadata filename: ${META_FILENAME}`)
  }
  return segments.join('/')
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let lastErr: unknown
  for (let attempt = 0; attempt < RENAME_RETRIES; attempt += 1) {
    try {
      await fs.rename(src, dest)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if (
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') &&
        attempt < RENAME_RETRIES - 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS * (attempt + 1)))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export class SkillCacheManager {
  private readonly cacheRoot: string
  private readonly policy: PolicyEngine
  private readonly getProfileId: () => string
  private readonly targetLocks = new Map<string, Promise<void>>()
  private readonly sessions = new Map<string, SyncSession>()

  constructor(
    cacheRoot: string,
    policy: PolicyEngine,
    opts?: {
      getProfileId?: () => string
    },
  ) {
    this.cacheRoot = path.resolve(cacheRoot)
    this.policy = policy
    this.getProfileId = opts?.getProfileId ?? (() => 'default')
  }

  getCacheRoot(): string {
    return this.cacheRoot
  }

  killAll(): void {
    const active = Array.from(this.sessions.values())
    this.sessions.clear()
    for (const session of active) {
      void fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private assertNotAborted(): void {
    if (this.policy.isKillSwitchActive()) {
      throw new BridgeRpcError(
        'USER_ABORTED',
        'Local bridge kill switch is active; skill sync aborted',
      )
    }
  }

  private resolveProfileSegment(): string {
    const raw = this.getProfileId()
    return validateSegment(raw || 'default', 'profile_id')
  }

  private resolveTarget(
    workspaceId: string,
    safeName: string,
    version: string,
  ): { lockKey: string; targetDir: string } {
    const profileId = this.resolveProfileSegment()
    const targetDir = path.join(this.cacheRoot, profileId, workspaceId, safeName, version)
    const lockKey = `${profileId}/${workspaceId}/${safeName}/${version}`
    return { lockKey, targetDir }
  }

  private async ensureCacheRootAndVerifyContainment(candidatePath: string): Promise<string> {
    await fs.mkdir(this.cacheRoot, { recursive: true })
    const realCacheRoot = await fs.realpath(this.cacheRoot)
    const canonical = resolveCanonicalPath(candidatePath)
    if (
      !isContainedIn(canonical, realCacheRoot, process.platform) ||
      canonical.toLowerCase() === realCacheRoot.toLowerCase()
    ) {
      throw new BridgeRpcError('PATH_OUT_OF_SCOPE', 'Skill cache path escapes managed root')
    }
    return canonical
  }

  private async withTargetLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.targetLocks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.targetLocks.set(lockKey, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.targetLocks.get(lockKey) === tail) {
        this.targetLocks.delete(lockKey)
      }
    }
  }

  private async verifyCachedEntry(targetDir: string, expectedHash: string): Promise<string | null> {
    try {
      const realCacheRoot = await fs.realpath(this.cacheRoot)
      const realTarget = await fs.realpath(targetDir)
      if (
        !isContainedIn(realTarget, realCacheRoot, process.platform) ||
        realTarget.toLowerCase() === realCacheRoot.toLowerCase()
      ) {
        return null
      }
      const metaRaw = await fs.readFile(path.join(realTarget, META_FILENAME), 'utf-8')
      const meta = JSON.parse(metaRaw) as Partial<SkillMeta>
      if (meta.content_hash !== expectedHash) return null
      if (!Array.isArray(meta.files) || meta.files.length === 0) return null
      for (const rel of meta.files) {
        if (typeof rel !== 'string') return null
        const safeRel = validateRelativeSkillFilePath(rel)
        const fullPath = path.join(realTarget, safeRel.split('/').join(path.sep))
        const lst = await fs.lstat(fullPath)
        if (!lst.isFile() || lst.isSymbolicLink()) return null
      }
      return realTarget
    } catch {
      return null
    }
  }

  private async commitStagingDir(
    targetDir: string,
    stagingDir: string,
    contentHash: string,
    recordedFiles: string[],
  ): Promise<string> {
    this.assertNotAborted()
    await this.ensureCacheRootAndVerifyContainment(targetDir)
    await this.ensureCacheRootAndVerifyContainment(stagingDir)

    const meta: SkillMeta = {
      content_hash: contentHash,
      synced_at: new Date().toISOString(),
      files: recordedFiles,
    }
    await fs.writeFile(path.join(stagingDir, META_FILENAME), JSON.stringify(meta, null, 2), {
      mode: 0o644,
    })

    this.assertNotAborted()

    const parentDir = path.dirname(targetDir)
    const versionName = path.basename(targetDir)
    const backupDir = path.join(
      parentDir,
      `.${versionName}.bak-${crypto.randomBytes(6).toString('hex')}`,
    )

    let hasBackup = false
    try {
      try {
        await fs.lstat(targetDir)
        await renameWithRetry(targetDir, backupDir)
        hasBackup = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err
        }
      }

      try {
        await renameWithRetry(stagingDir, targetDir)
      } catch (swapErr) {
        if (hasBackup) {
          await renameWithRetry(backupDir, targetDir).catch(() => {})
        }
        throw swapErr
      }
    } finally {
      if (hasBackup) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    const canonical = await this.ensureCacheRootAndVerifyContainment(await fs.realpath(targetDir))
    this.policy.addManagedReadOnlyRoot(canonical)
    return canonical
  }

  async handle(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.assertNotAborted()

    switch (method) {
      case 'check': {
        const workspaceId = validateSegment(params.workspace_id, 'workspace_id')
        const safeName = validateSegment(params.safe_name, 'safe_name')
        const version = validateSegment(params.version, 'version')
        const contentHash =
          typeof params.content_hash === 'string' ? params.content_hash.trim() : ''
        if (!contentHash) {
          throw new BridgeRpcError('INVALID_PARAMS', 'content_hash is required')
        }

        const { targetDir } = this.resolveTarget(workspaceId, safeName, version)
        const cachedPath = await this.verifyCachedEntry(targetDir, contentHash)
        if (cachedPath) {
          this.policy.addManagedReadOnlyRoot(cachedPath)
          return { cached: true, local_path: cachedPath }
        }
        return { cached: false, local_path: null }
      }

      case 'sync': {
        const workspaceId = validateSegment(params.workspace_id, 'workspace_id')
        const safeName = validateSegment(params.safe_name, 'safe_name')
        const version = validateSegment(params.version, 'version')
        const contentHash =
          typeof params.content_hash === 'string' ? params.content_hash.trim() : ''
        if (!contentHash) {
          throw new BridgeRpcError('INVALID_PARAMS', 'content_hash is required')
        }
        if (!Array.isArray(params.files) || params.files.length === 0) {
          throw new BridgeRpcError('INVALID_PARAMS', 'Skill bundle must contain at least one file')
        }
        if (params.files.length > MAX_FILES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Skill bundle exceeds file count limit (${params.files.length} > ${MAX_FILES})`,
          )
        }

        const decodedFiles: Array<{ relPath: string; content: Buffer }> = []
        const seenLowerPaths = new Set<string>()
        let totalBytes = 0
        for (const item of params.files) {
          if (!item || typeof item !== 'object') {
            throw new BridgeRpcError('INVALID_PARAMS', 'Invalid file entry in skill bundle')
          }
          const entry = item as Record<string, unknown>
          const relPath = validateRelativeSkillFilePath(entry.path)
          const lowerRel = relPath.toLowerCase()
          if (seenLowerPaths.has(lowerRel)) {
            throw new BridgeRpcError('INVALID_PARAMS', `Duplicate skill file path: ${relPath}`)
          }
          seenLowerPaths.add(lowerRel)
          if (typeof entry.content_b64 !== 'string') {
            throw new BridgeRpcError('INVALID_PARAMS', `Missing content_b64 for ${relPath}`)
          }
          const buf = Buffer.from(entry.content_b64, 'base64')
          if (buf.length > MAX_FILE_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `Skill file ${relPath} exceeds size limit (${buf.length} > ${MAX_FILE_BYTES})`,
            )
          }
          totalBytes += buf.length
          if (totalBytes > MAX_SINGLE_FRAME_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `Single-frame skill sync exceeds limit (${totalBytes} > ${MAX_SINGLE_FRAME_BYTES}); use chunked sync`,
            )
          }
          decodedFiles.push({ relPath, content: buf })
        }

        const { lockKey, targetDir } = this.resolveTarget(workspaceId, safeName, version)
        const canonical = await this.withTargetLock(lockKey, async () => {
          this.assertNotAborted()
          const alreadyCached = await this.verifyCachedEntry(targetDir, contentHash)
          if (alreadyCached) {
            this.policy.addManagedReadOnlyRoot(alreadyCached)
            return alreadyCached
          }

          await this.ensureCacheRootAndVerifyContainment(targetDir)
          const parentDir = path.dirname(targetDir)
          await fs.mkdir(parentDir, { recursive: true })
          await this.ensureCacheRootAndVerifyContainment(parentDir)

          const stagingDir = path.join(
            parentDir,
            `.${version}.tmp-${crypto.randomBytes(6).toString('hex')}`,
          )
          try {
            await fs.mkdir(stagingDir, { recursive: true })
            await this.ensureCacheRootAndVerifyContainment(stagingDir)
            for (const { relPath, content } of decodedFiles) {
              this.assertNotAborted()
              const destPath = path.join(stagingDir, relPath.split('/').join(path.sep))
              await fs.mkdir(path.dirname(destPath), { recursive: true })
              await fs.writeFile(destPath, content, { mode: 0o644 })
            }
            return await this.commitStagingDir(
              targetDir,
              stagingDir,
              contentHash,
              decodedFiles.map((f) => f.relPath),
            )
          } catch (err) {
            await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
            if (err instanceof BridgeRpcError) throw err
            throw new BridgeRpcError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to sync skill bundle',
            )
          }
        })

        return { local_path: canonical }
      }

      case 'sync_begin': {
        const workspaceId = validateSegment(params.workspace_id, 'workspace_id')
        const safeName = validateSegment(params.safe_name, 'safe_name')
        const version = validateSegment(params.version, 'version')
        const contentHash =
          typeof params.content_hash === 'string' ? params.content_hash.trim() : ''
        if (!contentHash) {
          throw new BridgeRpcError('INVALID_PARAMS', 'content_hash is required')
        }

        const { lockKey, targetDir } = this.resolveTarget(workspaceId, safeName, version)
        await this.ensureCacheRootAndVerifyContainment(targetDir)
        const parentDir = path.dirname(targetDir)
        await fs.mkdir(parentDir, { recursive: true })
        await this.ensureCacheRootAndVerifyContainment(parentDir)

        const syncId = `sync-${crypto.randomBytes(8).toString('hex')}`
        const stagingDir = path.join(parentDir, `.${version}.staged-${syncId}`)
        await fs.mkdir(stagingDir, { recursive: true })
        await this.ensureCacheRootAndVerifyContainment(stagingDir)

        this.sessions.set(syncId, {
          syncId,
          lockKey,
          targetDir,
          stagingDir,
          contentHash,
          fileSizes: new Map(),
          seenLowerPaths: new Map(),
          totalBytes: 0,
        })
        return { sync_id: syncId }
      }

      case 'sync_chunk': {
        const syncId = typeof params.sync_id === 'string' ? params.sync_id : ''
        const session = this.sessions.get(syncId)
        if (!session) {
          throw new BridgeRpcError('INVALID_PARAMS', `Unknown sync_id: ${syncId}`)
        }
        const relPath = validateRelativeSkillFilePath(params.path)
        const append = Boolean(params.append)
        if (typeof params.content_b64 !== 'string') {
          throw new BridgeRpcError('INVALID_PARAMS', `Missing content_b64 for ${relPath}`)
        }
        const buf = Buffer.from(params.content_b64, 'base64')
        if (buf.length > MAX_CHUNK_BYTES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Chunk exceeds limit (${buf.length} > ${MAX_CHUNK_BYTES})`,
          )
        }

        const lowerRel = relPath.toLowerCase()
        const existingRel = session.seenLowerPaths.get(lowerRel)
        if (existingRel && existingRel !== relPath) {
          throw new BridgeRpcError('INVALID_PARAMS', `Duplicate skill file path: ${relPath}`)
        }
        if (!append && existingRel) {
          throw new BridgeRpcError('INVALID_PARAMS', `Duplicate skill file path: ${relPath}`)
        }
        if (append && !existingRel) {
          throw new BridgeRpcError(
            'INVALID_PARAMS',
            `Cannot append to uninitialized file: ${relPath}`,
          )
        }
        if (!existingRel && session.fileSizes.size >= MAX_FILES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Skill bundle exceeds file count limit (> ${MAX_FILES})`,
          )
        }

        const nextFileSize = (session.fileSizes.get(relPath) ?? 0) + buf.length
        if (nextFileSize > MAX_FILE_BYTES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Skill file ${relPath} exceeds size limit (${nextFileSize} > ${MAX_FILE_BYTES})`,
          )
        }
        const nextTotal = session.totalBytes + buf.length
        if (nextTotal > MAX_TOTAL_BYTES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Skill bundle exceeds total size limit (${nextTotal} > ${MAX_TOTAL_BYTES})`,
          )
        }

        const destPath = path.join(session.stagingDir, relPath.split('/').join(path.sep))
        await fs.mkdir(path.dirname(destPath), { recursive: true })
        await this.ensureCacheRootAndVerifyContainment(destPath)
        if (append) {
          await fs.appendFile(destPath, buf)
        } else {
          await fs.writeFile(destPath, buf, { mode: 0o644 })
          session.seenLowerPaths.set(lowerRel, relPath)
        }
        session.fileSizes.set(relPath, nextFileSize)
        session.totalBytes = nextTotal
        return { ok: true, bytes: buf.length }
      }

      case 'sync_commit': {
        const syncId = typeof params.sync_id === 'string' ? params.sync_id : ''
        const session = this.sessions.get(syncId)
        if (!session) {
          throw new BridgeRpcError('INVALID_PARAMS', `Unknown sync_id: ${syncId}`)
        }
        this.sessions.delete(syncId)

        if (session.fileSizes.size === 0) {
          await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
          throw new BridgeRpcError('INVALID_PARAMS', 'Skill bundle must contain at least one file')
        }

        const canonical = await this.withTargetLock(session.lockKey, async () => {
          try {
            this.assertNotAborted()
            const alreadyCached = await this.verifyCachedEntry(
              session.targetDir,
              session.contentHash,
            )
            if (alreadyCached) {
              await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
              this.policy.addManagedReadOnlyRoot(alreadyCached)
              return alreadyCached
            }
            return await this.commitStagingDir(
              session.targetDir,
              session.stagingDir,
              session.contentHash,
              Array.from(session.fileSizes.keys()),
            )
          } catch (err) {
            await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
            if (err instanceof BridgeRpcError) throw err
            throw new BridgeRpcError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to commit skill bundle',
            )
          }
        })
        return { local_path: canonical }
      }

      case 'sync_abort': {
        const syncId = typeof params.sync_id === 'string' ? params.sync_id : ''
        const session = this.sessions.get(syncId)
        if (session) {
          this.sessions.delete(syncId)
          await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
        }
        return { aborted: true }
      }

      default:
        throw new BridgeRpcError('INVALID_PARAMS', `Unsupported skills method: ${method}`)
    }
  }
}
