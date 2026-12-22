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
const MAX_SESSIONS = 16
const SESSION_TTL_MS = 5 * 60 * 1000
const RENAME_RETRIES = 4
const RENAME_RETRY_DELAY_MS = 40

interface SkillMeta {
  content_hash: string
  synced_at: string
  files: string[]
}

interface SyncSession {
  syncId: string
  epoch: number
  scopeKey: string
  lockKey: string
  slotKey: string
  partitionDir: string
  targetDir: string
  stagingDir: string
  contentHash: string
  fileSizes: Map<string, number>
  seenLowerPaths: Map<string, string>
  totalBytes: number
  lastActivityAt: number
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

function isStrictlyContainedIn(child: string, parent: string, platform: NodeJS.Platform): boolean {
  if (!isContainedIn(child, parent, platform)) return false
  const normChild =
    platform === 'darwin' || platform === 'win32'
      ? path.resolve(child).toLowerCase()
      : path.resolve(child)
  const normParent =
    platform === 'darwin' || platform === 'win32'
      ? path.resolve(parent).toLowerCase()
      : path.resolve(parent)
  return normChild !== normParent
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
  private readonly platform: NodeJS.Platform
  private readonly targetLocks = new Map<string, Promise<void>>()
  private readonly sessionLocks = new Map<string, Promise<void>>()
  private readonly sessions = new Map<string, SyncSession>()
  private epoch = 0

  constructor(
    cacheRoot: string,
    policy: PolicyEngine,
    opts?: {
      getProfileId?: () => string
      platform?: NodeJS.Platform
    },
  ) {
    this.cacheRoot = path.resolve(cacheRoot)
    this.policy = policy
    this.getProfileId = opts?.getProfileId ?? (() => 'default')
    this.platform = opts?.platform ?? process.platform
  }

  getCacheRoot(): string {
    return this.cacheRoot
  }

  killAll(): void {
    this.epoch += 1
    const active = Array.from(this.sessions.values())
    this.sessions.clear()
    for (const session of active) {
      void fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private assertActive(startEpoch: number): void {
    if (this.policy.isKillSwitchActive()) {
      throw new BridgeRpcError(
        'USER_ABORTED',
        'Local bridge kill switch is active; skill sync aborted',
      )
    }
    if (this.epoch !== startEpoch) {
      throw new BridgeRpcError('RPC_CANCELLED', 'Skill sync cancelled due to bridge reset')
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
  ): { lockKey: string; slotKey: string; partitionDir: string; targetDir: string } {
    const profileId = this.resolveProfileSegment()
    const partitionDir = path.join(this.cacheRoot, profileId, workspaceId, safeName)
    const targetDir = path.join(partitionDir, version)
    const slotKey = `${profileId}/${workspaceId}/${safeName}`
    const lockKey = `${slotKey}/${version}`
    return { lockKey, slotKey, partitionDir, targetDir }
  }

  private async ensureCacheRootAndVerifyContainment(
    candidatePath: string,
    expectedParent?: string,
  ): Promise<string> {
    await fs.mkdir(this.cacheRoot, { recursive: true })
    const realCacheRoot = await fs.realpath(this.cacheRoot)
    let canonical: string
    try {
      canonical = resolveCanonicalPath(candidatePath)
    } catch {
      throw new BridgeRpcError('PATH_OUT_OF_SCOPE', 'Unable to resolve canonical skill cache path')
    }
    if (!isStrictlyContainedIn(canonical, realCacheRoot, this.platform)) {
      throw new BridgeRpcError('PATH_OUT_OF_SCOPE', 'Skill cache path escapes managed root')
    }
    if (expectedParent) {
      let canonicalParent: string
      try {
        canonicalParent = resolveCanonicalPath(expectedParent)
      } catch {
        throw new BridgeRpcError(
          'PATH_OUT_OF_SCOPE',
          'Unable to resolve canonical skill partition path',
        )
      }
      if (
        !isStrictlyContainedIn(canonicalParent, realCacheRoot, this.platform) ||
        !isStrictlyContainedIn(canonical, canonicalParent, this.platform)
      ) {
        throw new BridgeRpcError('PATH_OUT_OF_SCOPE', 'Skill cache path escapes partition root')
      }
    }
    return canonical
  }

  private async withLock<T>(
    map: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = map.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    map.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (map.get(key) === tail) {
        map.delete(key)
      }
    }
  }

  private grantReadOnlyAccess(
    scopeKey: string | undefined,
    slotKey: string,
    canonicalDir: string,
  ): void {
    if (!scopeKey || !scopeKey.trim()) return
    this.policy.grantManagedReadOnlyRoot(scopeKey, slotKey, canonicalDir)
  }

  private evictExpiredSessions(): void {
    const now = Date.now()
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastActivityAt > SESSION_TTL_MS) {
        this.sessions.delete(id)
        void fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  private async verifyCachedEntry(
    targetDir: string,
    partitionDir: string,
    expectedHash: string,
  ): Promise<string | null> {
    try {
      const partitionLst = await fs.lstat(partitionDir)
      const targetLst = await fs.lstat(targetDir)
      if (
        !partitionLst.isDirectory() ||
        partitionLst.isSymbolicLink() ||
        !targetLst.isDirectory() ||
        targetLst.isSymbolicLink()
      ) {
        return null
      }
      const realCacheRoot = await fs.realpath(this.cacheRoot)
      const realPartition = await fs.realpath(partitionDir)
      const realTarget = await fs.realpath(targetDir)
      if (
        !isStrictlyContainedIn(realPartition, realCacheRoot, this.platform) ||
        !isStrictlyContainedIn(realTarget, realPartition, this.platform)
      ) {
        return null
      }
      const metaPath = path.join(realTarget, META_FILENAME)
      const metaStat = await fs.lstat(metaPath)
      if (!metaStat.isFile() || metaStat.isSymbolicLink()) return null
      const metaRaw = await fs.readFile(metaPath, 'utf-8')
      const meta = JSON.parse(metaRaw) as Partial<SkillMeta>
      if (meta.content_hash !== expectedHash) return null
      if (!Array.isArray(meta.files) || meta.files.length === 0) return null
      for (const rel of meta.files) {
        if (typeof rel !== 'string') return null
        const safeRel = validateRelativeSkillFilePath(rel)
        const fullPath = path.join(realTarget, safeRel.split('/').join(path.sep))
        const lst = await fs.lstat(fullPath)
        if (!lst.isFile() || lst.isSymbolicLink()) return null
        const realFile = await fs.realpath(fullPath)
        if (!isStrictlyContainedIn(realFile, realTarget, this.platform)) return null
      }
      return realTarget
    } catch {
      return null
    }
  }

  private async commitStagingDir(
    startEpoch: number,
    scopeKey: string | undefined,
    slotKey: string,
    partitionDir: string,
    targetDir: string,
    stagingDir: string,
    contentHash: string,
    recordedFiles: string[],
  ): Promise<string> {
    this.assertActive(startEpoch)
    await this.ensureCacheRootAndVerifyContainment(targetDir, partitionDir)
    await this.ensureCacheRootAndVerifyContainment(stagingDir, partitionDir)

    const meta: SkillMeta = {
      content_hash: contentHash,
      synced_at: new Date().toISOString(),
      files: recordedFiles,
    }
    await fs.writeFile(path.join(stagingDir, META_FILENAME), JSON.stringify(meta, null, 2), {
      mode: 0o644,
    })

    this.assertActive(startEpoch)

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

    this.assertActive(startEpoch)
    const canonical = await this.ensureCacheRootAndVerifyContainment(
      await fs.realpath(targetDir),
      partitionDir,
    )
    this.assertActive(startEpoch)
    this.grantReadOnlyAccess(scopeKey, slotKey, canonical)
    return canonical
  }

  async handle(
    method: string,
    params: Record<string, unknown>,
    scopeKey?: string,
  ): Promise<Record<string, unknown>> {
    const startEpoch = this.epoch
    this.assertActive(startEpoch)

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

        const { lockKey, slotKey, partitionDir, targetDir } = this.resolveTarget(
          workspaceId,
          safeName,
          version,
        )
        const cachedPath = await this.withLock(this.targetLocks, lockKey, async () => {
          this.assertActive(startEpoch)
          const verified = await this.verifyCachedEntry(targetDir, partitionDir, contentHash)
          this.assertActive(startEpoch)
          if (verified) {
            this.grantReadOnlyAccess(scopeKey, slotKey, verified)
          }
          return verified
        })
        if (cachedPath) {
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

        const { lockKey, slotKey, partitionDir, targetDir } = this.resolveTarget(
          workspaceId,
          safeName,
          version,
        )
        const canonical = await this.withLock(this.targetLocks, lockKey, async () => {
          this.assertActive(startEpoch)
          const alreadyCached = await this.verifyCachedEntry(targetDir, partitionDir, contentHash)
          this.assertActive(startEpoch)
          if (alreadyCached) {
            this.grantReadOnlyAccess(scopeKey, slotKey, alreadyCached)
            return alreadyCached
          }

          await this.ensureCacheRootAndVerifyContainment(targetDir, partitionDir)
          await fs.mkdir(partitionDir, { recursive: true })
          await this.ensureCacheRootAndVerifyContainment(partitionDir)

          const stagingDir = path.join(
            partitionDir,
            `.${version}.tmp-${crypto.randomBytes(6).toString('hex')}`,
          )
          try {
            this.assertActive(startEpoch)
            await fs.mkdir(stagingDir, { recursive: true })
            await this.ensureCacheRootAndVerifyContainment(stagingDir, partitionDir)
            for (const { relPath, content } of decodedFiles) {
              this.assertActive(startEpoch)
              const destPath = path.join(stagingDir, relPath.split('/').join(path.sep))
              await this.ensureCacheRootAndVerifyContainment(destPath, stagingDir)
              await fs.mkdir(path.dirname(destPath), { recursive: true })
              await fs.writeFile(destPath, content, { mode: 0o644 })
            }
            return await this.commitStagingDir(
              startEpoch,
              scopeKey,
              slotKey,
              partitionDir,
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
        this.evictExpiredSessions()
        if (this.sessions.size >= MAX_SESSIONS) {
          throw new BridgeRpcError('INTERNAL_ERROR', 'Too many concurrent skill sync sessions')
        }
        const workspaceId = validateSegment(params.workspace_id, 'workspace_id')
        const safeName = validateSegment(params.safe_name, 'safe_name')
        const version = validateSegment(params.version, 'version')
        const contentHash =
          typeof params.content_hash === 'string' ? params.content_hash.trim() : ''
        if (!contentHash) {
          throw new BridgeRpcError('INVALID_PARAMS', 'content_hash is required')
        }

        const { lockKey, slotKey, partitionDir, targetDir } = this.resolveTarget(
          workspaceId,
          safeName,
          version,
        )
        await this.ensureCacheRootAndVerifyContainment(targetDir, partitionDir)
        await fs.mkdir(partitionDir, { recursive: true })
        await this.ensureCacheRootAndVerifyContainment(partitionDir)
        this.assertActive(startEpoch)

        const syncId = `sync-${crypto.randomBytes(8).toString('hex')}`
        const stagingDir = path.join(partitionDir, `.${version}.staged-${syncId}`)
        try {
          await fs.mkdir(stagingDir, { recursive: true })
          await this.ensureCacheRootAndVerifyContainment(stagingDir, partitionDir)
          this.assertActive(startEpoch)
          if (this.sessions.size >= MAX_SESSIONS) {
            throw new BridgeRpcError('INTERNAL_ERROR', 'Too many concurrent skill sync sessions')
          }
        } catch (err) {
          await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
          throw err
        }

        this.sessions.set(syncId, {
          syncId,
          epoch: startEpoch,
          scopeKey: scopeKey ?? '',
          lockKey,
          slotKey,
          partitionDir,
          targetDir,
          stagingDir,
          contentHash,
          fileSizes: new Map(),
          seenLowerPaths: new Map(),
          totalBytes: 0,
          lastActivityAt: Date.now(),
        })
        return { sync_id: syncId }
      }

      case 'sync_chunk': {
        const syncId = typeof params.sync_id === 'string' ? params.sync_id : ''
        return await this.withLock(this.sessionLocks, syncId, async () => {
          this.assertActive(startEpoch)
          const session = this.sessions.get(syncId)
          if (!session) {
            throw new BridgeRpcError('INVALID_PARAMS', `Unknown sync_id: ${syncId}`)
          }
          if (session.scopeKey !== (scopeKey ?? '')) {
            throw new BridgeRpcError('PERMISSION_DENIED', 'sync_id does not belong to this session')
          }
          this.assertActive(session.epoch)
          session.lastActivityAt = Date.now()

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

          const prevFileSize = session.fileSizes.get(relPath)
          const nextFileSize = (prevFileSize ?? 0) + buf.length
          if (nextFileSize > MAX_FILE_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `Skill file ${relPath} exceeds size limit (${nextFileSize} > ${MAX_FILE_BYTES})`,
            )
          }
          const prevTotal = session.totalBytes
          const nextTotal = prevTotal + buf.length
          if (nextTotal > MAX_TOTAL_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `Skill bundle exceeds total size limit (${nextTotal} > ${MAX_TOTAL_BYTES})`,
            )
          }

          const destPath = path.join(session.stagingDir, relPath.split('/').join(path.sep))
          // Verify containment BEFORE mkdir/write so symlinked staging dirs cannot escape.
          await this.ensureCacheRootAndVerifyContainment(session.stagingDir, session.partitionDir)
          await this.ensureCacheRootAndVerifyContainment(destPath, session.stagingDir)
          this.assertActive(session.epoch)

          // Reserve accounting before awaiting disk I/O; roll back on error.
          if (!append) {
            session.seenLowerPaths.set(lowerRel, relPath)
          }
          session.fileSizes.set(relPath, nextFileSize)
          session.totalBytes = nextTotal

          try {
            await fs.mkdir(path.dirname(destPath), { recursive: true })
            this.assertActive(session.epoch)
            if (append) {
              await fs.appendFile(destPath, buf)
            } else {
              await fs.writeFile(destPath, buf, { mode: 0o644 })
            }
          } catch (err) {
            if (!append) {
              session.seenLowerPaths.delete(lowerRel)
            }
            if (prevFileSize === undefined) {
              session.fileSizes.delete(relPath)
            } else {
              session.fileSizes.set(relPath, prevFileSize)
            }
            session.totalBytes = prevTotal
            throw err
          }

          return { ok: true, bytes: buf.length }
        })
      }

      case 'sync_commit': {
        const syncId = typeof params.sync_id === 'string' ? params.sync_id : ''
        const session = await this.withLock(this.sessionLocks, syncId, async () => {
          this.assertActive(startEpoch)
          const active = this.sessions.get(syncId)
          if (!active) {
            throw new BridgeRpcError('INVALID_PARAMS', `Unknown sync_id: ${syncId}`)
          }
          if (active.scopeKey !== (scopeKey ?? '')) {
            throw new BridgeRpcError('PERMISSION_DENIED', 'sync_id does not belong to this session')
          }
          this.assertActive(active.epoch)
          this.sessions.delete(syncId)
          return active
        })

        if (session.fileSizes.size === 0) {
          await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
          throw new BridgeRpcError('INVALID_PARAMS', 'Skill bundle must contain at least one file')
        }

        const canonical = await this.withLock(this.targetLocks, session.lockKey, async () => {
          try {
            this.assertActive(session.epoch)
            const alreadyCached = await this.verifyCachedEntry(
              session.targetDir,
              session.partitionDir,
              session.contentHash,
            )
            this.assertActive(session.epoch)
            if (alreadyCached) {
              await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
              this.assertActive(session.epoch)
              this.grantReadOnlyAccess(scopeKey, session.slotKey, alreadyCached)
              return alreadyCached
            }
            return await this.commitStagingDir(
              session.epoch,
              scopeKey,
              session.slotKey,
              session.partitionDir,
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
        await this.withLock(this.sessionLocks, syncId, async () => {
          const session = this.sessions.get(syncId)
          if (session && session.scopeKey === (scopeKey ?? '')) {
            this.sessions.delete(syncId)
            await fs.rm(session.stagingDir, { recursive: true, force: true }).catch(() => {})
          }
        })
        return { aborted: true }
      }

      default:
        throw new BridgeRpcError('INVALID_PARAMS', `Unsupported skills method: ${method}`)
    }
  }
}
