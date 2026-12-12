import fs from 'node:fs/promises'
import path from 'node:path'
import type { PolicyEngine } from './policyEngine'

const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_BINARY_BYTES = 10 * 1024 * 1024
const MAX_CHANGED_FILES = 100

export class BridgeRpcError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

export interface ChangedFileEntry {
  path: string
  updatedAt: string
}

export class FsRunner {
  private readonly policy: PolicyEngine
  private changedFiles: ChangedFileEntry[] = []

  constructor(policy: PolicyEngine) {
    this.policy = policy
  }

  getChangedFiles(): ChangedFileEntry[] {
    return this.changedFiles.map((f) => ({ ...f }))
  }

  clearChangedFiles(): void {
    this.changedFiles = []
  }

  private recordChangedFile(canonicalPath: string): void {
    this.changedFiles = [
      { path: canonicalPath, updatedAt: new Date().toISOString() },
      ...this.changedFiles.filter((f) => f.path !== canonicalPath),
    ].slice(0, MAX_CHANGED_FILES)
  }

  private assertPath(rawPath: string, risk: 'L0' | 'L1'): string {
    const decision = this.policy.evaluatePath(rawPath, risk)
    if (!decision.allowed || !decision.canonicalPath) {
      throw new BridgeRpcError(
        decision.denyCode ?? 'PERMISSION_DENIED',
        decision.reason ?? 'Path denied by local policy',
      )
    }
    return decision.canonicalPath
  }

  async handle(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawPath = String(params.path ?? '')
    switch (method) {
      case 'list_dir': {
        const canonical = this.assertPath(rawPath || '.', 'L0')
        let dirents
        try {
          dirents = await fs.readdir(canonical, { withFileTypes: true })
        } catch (err) {
          throw this.mapFsError(err)
        }
        const entries = []
        for (const d of dirents) {
          const full = path.join(canonical, d.name)
          try {
            const st = await fs.stat(full)
            entries.push({
              path: full,
              name: d.name,
              is_dir: st.isDirectory(),
              size: st.size,
              modified_at: st.mtime.toISOString(),
            })
          } catch {
            // Skip unreadable or broken symlink entries.
          }
        }
        return { entries }
      }

      case 'stat_file': {
        const canonical = this.assertPath(rawPath, 'L0')
        try {
          const st = await fs.stat(canonical)
          return {
            path: canonical,
            name: path.basename(canonical),
            is_dir: st.isDirectory(),
            size: st.size,
            modified_at: st.mtime.toISOString(),
          }
        } catch (err) {
          throw this.mapFsError(err)
        }
      }

      case 'read_text': {
        const canonical = this.assertPath(rawPath, 'L0')
        const maxBytes =
          typeof params.max_bytes === 'number' && params.max_bytes > 0
            ? Math.min(params.max_bytes, DEFAULT_MAX_BINARY_BYTES)
            : DEFAULT_MAX_TEXT_BYTES
        try {
          const st = await fs.stat(canonical)
          if (st.size > maxBytes) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `File exceeds max_bytes limit (${st.size} > ${maxBytes})`,
            )
          }
          const content = await fs.readFile(canonical, 'utf-8')
          return { content }
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err
          throw this.mapFsError(err)
        }
      }

      case 'read_bytes': {
        const canonical = this.assertPath(rawPath, 'L0')
        try {
          const st = await fs.stat(canonical)
          if (st.size > DEFAULT_MAX_BINARY_BYTES) {
            throw new BridgeRpcError(
              'FILE_TOO_LARGE',
              `File exceeds binary transfer limit (${st.size} > ${DEFAULT_MAX_BINARY_BYTES})`,
            )
          }
          const buf = await fs.readFile(canonical)
          return { content_b64: buf.toString('base64') }
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err
          throw this.mapFsError(err)
        }
      }

      case 'write_bytes': {
        const canonical = this.assertPath(rawPath, 'L1')
        const contentB64 = String(params.content_b64 ?? '')
        const buf = Buffer.from(contentB64, 'base64')
        if (buf.length > DEFAULT_MAX_BINARY_BYTES) {
          throw new BridgeRpcError('FILE_TOO_LARGE', 'Payload exceeds binary write limit')
        }
        try {
          await fs.mkdir(path.dirname(canonical), { recursive: true })
          await fs.writeFile(canonical, buf)
          this.recordChangedFile(canonical)
          return { written: buf.length, path: canonical }
        } catch (err) {
          throw this.mapFsError(err)
        }
      }

      default:
        throw new BridgeRpcError('INVALID_PARAMS', `Unsupported fs method: ${method}`)
    }
  }

  private mapFsError(err: unknown): BridgeRpcError {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      return new BridgeRpcError('FILE_NOT_FOUND', 'File or directory not found')
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return new BridgeRpcError('PERMISSION_DENIED', 'OS denied file access')
    }
    return new BridgeRpcError(
      'INTERNAL_ERROR',
      err instanceof Error ? err.message : 'Filesystem operation failed',
    )
  }
}
