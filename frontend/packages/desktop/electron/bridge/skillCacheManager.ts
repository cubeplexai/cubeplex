import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BridgeRpcError } from './fsRunner'
import type { PolicyEngine } from './policyEngine'

const META_FILENAME = '.skill-meta.json'
const SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/
const MAX_FILES = 500
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_BYTES = 50 * 1024 * 1024

interface SkillMeta {
  content_hash: string
  synced_at: string
}

function validateSegment(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SEGMENT_RE.test(value) || value === '.' || value === '..') {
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
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new BridgeRpcError('INVALID_PARAMS', `Unsafe skill file path: ${raw}`)
  }
  if (segments.length === 1 && segments[0] === META_FILENAME) {
    throw new BridgeRpcError('INVALID_PARAMS', `Reserved metadata filename: ${META_FILENAME}`)
  }
  return segments.join(path.sep)
}

export class SkillCacheManager {
  private readonly cacheRoot: string
  private readonly policy: PolicyEngine

  constructor(cacheRoot: string, policy: PolicyEngine) {
    this.cacheRoot = path.resolve(cacheRoot)
    this.policy = policy
  }

  getCacheRoot(): string {
    return this.cacheRoot
  }

  private assertNotAborted(): void {
    if (this.policy.isKillSwitchActive()) {
      throw new BridgeRpcError(
        'USER_ABORTED',
        'Local bridge kill switch is active; skill sync aborted',
      )
    }
  }

  private resolveTargetDir(workspaceId: string, safeName: string, version: string): string {
    return path.join(this.cacheRoot, workspaceId, safeName, version)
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

        const targetDir = this.resolveTargetDir(workspaceId, safeName, version)
        const metaPath = path.join(targetDir, META_FILENAME)
        try {
          const raw = await fs.readFile(metaPath, 'utf-8')
          const meta = JSON.parse(raw) as Partial<SkillMeta>
          if (meta.content_hash === contentHash) {
            const canonical = await fs.realpath(targetDir)
            return { cached: true, local_path: canonical }
          }
        } catch {
          // Cache miss or corrupt metadata.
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
        if (!Array.isArray(params.files)) {
          throw new BridgeRpcError('INVALID_PARAMS', 'files array is required')
        }
        if (params.files.length > MAX_FILES) {
          throw new BridgeRpcError(
            'FILE_TOO_LARGE',
            `Skill bundle exceeds file count limit (${params.files.length} > ${MAX_FILES})`,
          )
        }

        const decodedFiles: Array<{ relPath: string; content: Buffer }> = []
        let totalBytes = 0
        for (const item of params.files) {
          if (!item || typeof item !== 'object') {
            throw new BridgeRpcError('INVALID_PARAMS', 'Invalid file entry in skill bundle')
          }
          const entry = item as Record<string, unknown>
          const relPath = validateRelativeSkillFilePath(entry.path)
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
          if (totalBytes > MAX_TOTAL_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `Skill bundle exceeds total size limit (${totalBytes} > ${MAX_TOTAL_BYTES})`,
            )
          }
          decodedFiles.push({ relPath, content: buf })
        }

        const targetDir = this.resolveTargetDir(workspaceId, safeName, version)
        const parentDir = path.dirname(targetDir)
        await fs.mkdir(parentDir, { recursive: true })

        const stagingDir = path.join(
          parentDir,
          `.${version}.tmp-${crypto.randomBytes(6).toString('hex')}`,
        )
        try {
          await fs.mkdir(stagingDir, { recursive: true })
          for (const { relPath, content } of decodedFiles) {
            const destPath = path.join(stagingDir, relPath)
            await fs.mkdir(path.dirname(destPath), { recursive: true })
            await fs.writeFile(destPath, content, { mode: 0o644 })
          }
          const meta: SkillMeta = {
            content_hash: contentHash,
            synced_at: new Date().toISOString(),
          }
          await fs.writeFile(path.join(stagingDir, META_FILENAME), JSON.stringify(meta, null, 2), {
            mode: 0o644,
          })

          // Swap staging directory into place atomically where possible.
          await fs.rm(targetDir, { recursive: true, force: true })
          await fs.rename(stagingDir, targetDir)
        } catch (err) {
          await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
          if (err instanceof BridgeRpcError) throw err
          throw new BridgeRpcError(
            'INTERNAL_ERROR',
            err instanceof Error ? err.message : 'Failed to sync skill bundle',
          )
        }

        const canonical = await fs.realpath(targetDir)
        return { local_path: canonical }
      }

      default:
        throw new BridgeRpcError('INVALID_PARAMS', `Unsupported skills method: ${method}`)
    }
  }
}
