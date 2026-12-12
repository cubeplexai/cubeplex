import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PolicyDecision, PolicyEngine } from './policyEngine'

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

export type ApprovalCallback = (req: {
  riskLevel: 'L1' | 'L2'
  namespace: 'fs' | 'shell'
  method: string
  target: string
  summary: string
}) => Promise<boolean>

export class FsRunner {
  private readonly policy: PolicyEngine
  private readonly onChangedFilesUpdated?: () => void
  private readonly requestApproval?: ApprovalCallback
  private changedFiles: ChangedFileEntry[] = []
  private readonly pendingApprovals = new Set<string>()
  private readonly cancelledPending = new Set<string>()

  constructor(
    policy: PolicyEngine,
    opts?: {
      onChangedFilesUpdated?: () => void
      requestApproval?: ApprovalCallback
    },
  ) {
    this.policy = policy
    this.onChangedFilesUpdated = opts?.onChangedFilesUpdated
    this.requestApproval = opts?.requestApproval
  }

  getChangedFiles(): ChangedFileEntry[] {
    return this.changedFiles.map((f) => ({ ...f }))
  }

  clearChangedFiles(): void {
    this.changedFiles = []
    this.onChangedFilesUpdated?.()
  }

  cancel(requestId: string): void {
    if (this.pendingApprovals.has(requestId)) {
      this.cancelledPending.add(requestId)
    }
  }

  killAll(): void {
    for (const id of this.pendingApprovals) {
      this.cancelledPending.add(id)
    }
  }

  private recordChangedFile(canonicalPath: string): void {
    this.changedFiles = [
      { path: canonicalPath, updatedAt: new Date().toISOString() },
      ...this.changedFiles.filter((f) => f.path !== canonicalPath),
    ].slice(0, MAX_CHANGED_FILES)
    this.onChangedFilesUpdated?.()
  }

  private assertPath(
    rawPath: string,
    risk: 'L0' | 'L1',
  ): PolicyDecision & { canonicalPath: string } {
    const decision = this.policy.evaluatePath(rawPath, risk)
    if (!decision.allowed || !decision.canonicalPath) {
      throw new BridgeRpcError(
        decision.denyCode ?? 'PERMISSION_DENIED',
        decision.reason ?? 'Path denied by local policy',
      )
    }
    return decision as PolicyDecision & { canonicalPath: string }
  }

  private async ensureNotSymlink(filePath: string): Promise<void> {
    try {
      const lst = await fs.lstat(filePath)
      if (lst.isSymbolicLink()) {
        throw new BridgeRpcError('PATH_OUT_OF_SCOPE', 'Direct symlink write/read is not allowed')
      }
    } catch (err) {
      if (err instanceof BridgeRpcError) throw err
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw this.mapFsError(err)
      }
    }
  }

  async handle(
    method: string,
    params: Record<string, unknown>,
    requestId?: string,
  ): Promise<Record<string, unknown>> {
    const rawPath = String(params.path ?? '')
    switch (method) {
      case 'list_dir': {
        const { canonicalPath: canonical } = this.assertPath(rawPath || '.', 'L0')
        let dirents
        try {
          dirents = await fs.readdir(canonical, { withFileTypes: true })
        } catch (err) {
          throw this.mapFsError(err)
        }
        const entries = []
        for (const d of dirents) {
          const full = path.join(canonical, d.name)
          // Re-validate symlinks against PolicyEngine so list_dir never leaks
          // metadata for targets outside authorized roots or in sensitive paths.
          if (d.isSymbolicLink()) {
            const linkDecision = this.policy.evaluatePath(full, 'L0')
            if (!linkDecision.allowed) continue
          }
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
        const { canonicalPath: canonical } = this.assertPath(rawPath, 'L0')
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
        const { canonicalPath: canonical } = this.assertPath(rawPath, 'L0')
        const maxBytes =
          typeof params.max_bytes === 'number' && params.max_bytes > 0
            ? Math.min(params.max_bytes, DEFAULT_MAX_BINARY_BYTES)
            : DEFAULT_MAX_TEXT_BYTES
        try {
          await this.ensureNotSymlink(canonical)
          const fh = await fs.open(canonical, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
          try {
            const st = await fh.stat()
            if (st.size > maxBytes) {
              throw new BridgeRpcError(
                'FILE_TOO_LARGE',
                `File exceeds max_bytes limit (${st.size} > ${maxBytes})`,
              )
            }
            const content = await fh.readFile({ encoding: 'utf-8' })
            return { content }
          } finally {
            await fh.close()
          }
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err
          throw this.mapFsError(err)
        }
      }

      case 'read_bytes': {
        const { canonicalPath: canonical } = this.assertPath(rawPath, 'L0')
        try {
          await this.ensureNotSymlink(canonical)
          const fh = await fs.open(canonical, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
          try {
            const st = await fh.stat()
            if (st.size > DEFAULT_MAX_BINARY_BYTES) {
              throw new BridgeRpcError(
                'FILE_TOO_LARGE',
                `File exceeds binary transfer limit (${st.size} > ${DEFAULT_MAX_BINARY_BYTES})`,
              )
            }
            const buf = await fh.readFile()
            return { content_b64: buf.toString('base64') }
          } finally {
            await fh.close()
          }
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err
          throw this.mapFsError(err)
        }
      }

      case 'write_bytes': {
        let decision = this.assertPath(rawPath, 'L1')
        const contentB64 = String(params.content_b64 ?? '')
        const buf = Buffer.from(contentB64, 'base64')
        if (buf.length > DEFAULT_MAX_BINARY_BYTES) {
          throw new BridgeRpcError('FILE_TOO_LARGE', 'Payload exceeds binary write limit')
        }
        if (decision.requiresApproval) {
          if (!this.requestApproval) {
            throw new BridgeRpcError(
              'PERMISSION_DENIED',
              'User approval is required for local file writes in current approval mode',
            )
          }
          const approvedCanonicalPath = decision.canonicalPath
          if (requestId) this.pendingApprovals.add(requestId)
          let approved = false
          let wasCancelled = false
          try {
            approved = await this.requestApproval({
              riskLevel: 'L1',
              namespace: 'fs',
              method: 'write_bytes',
              target: approvedCanonicalPath,
              summary: `Write ${buf.length} bytes to ${approvedCanonicalPath}`,
            })
          } finally {
            if (requestId) {
              this.pendingApprovals.delete(requestId)
              wasCancelled = this.cancelledPending.delete(requestId)
            }
          }
          if (wasCancelled) {
            throw new BridgeRpcError(
              this.policy.isKillSwitchActive() ? 'USER_ABORTED' : 'RPC_CANCELLED',
              this.policy.isKillSwitchActive()
                ? 'Aborted by user kill switch'
                : 'File write cancelled while awaiting approval',
            )
          }
          if (!approved) {
            throw new BridgeRpcError('PERMISSION_DENIED', 'User denied local file write')
          }
          if (this.policy.isKillSwitchActive()) {
            throw new BridgeRpcError('USER_ABORTED', 'Aborted by user kill switch')
          }
          // Re-validate path after approval and ensure target did not shift to another root.
          decision = this.assertPath(rawPath, 'L1')
          if (decision.canonicalPath !== approvedCanonicalPath) {
            throw new BridgeRpcError(
              'PERMISSION_DENIED',
              'Target path changed while awaiting approval',
            )
          }
        }
        const canonical = decision.canonicalPath
        try {
          await fs.mkdir(path.dirname(canonical), { recursive: true })
          await this.ensureNotSymlink(canonical)
          const flags =
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_TRUNC |
            (fsConstants.O_NOFOLLOW ?? 0)
          const fh = await fs.open(canonical, flags, 0o644)
          try {
            await fh.writeFile(buf)
          } finally {
            await fh.close()
          }
          this.recordChangedFile(canonical)
          return { written: buf.length, path: canonical }
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err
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
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      return new BridgeRpcError('PERMISSION_DENIED', 'OS denied file access')
    }
    return new BridgeRpcError(
      'INTERNAL_ERROR',
      err instanceof Error ? err.message : 'Filesystem operation failed',
    )
  }
}
