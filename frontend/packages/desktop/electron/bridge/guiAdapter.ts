import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BridgeRpcError } from './fsRunner'
import type { PolicyEngine } from './policyEngine'
import type { GuiBridgeState, GuiPermissionStatus } from '../shared/types'

export type GuiApprovalRequest = {
  riskLevel: 'L1' | 'L2'
  namespace: 'gui'
  method: string
  target: string
  summary: string
  isStale?: () => boolean
}

export type GuiCommandRunner = (
  binary: string,
  args: string[],
  opts: { timeoutMs: number; onSpawn?: (child: ChildProcess) => void },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

export interface GuiAdapterOptions {
  binaryPath?: string
  enabled?: boolean
  platform?: NodeJS.Platform
  checkPermissions?: () => GuiBridgeState['permissions']
  requestApproval?: (req: GuiApprovalRequest) => Promise<boolean>
  runCommand?: GuiCommandRunner
  onStateChanged?: () => void
}

const MAX_STDOUT_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000
const SCREENSHOT_TIMEOUT_MS = 45_000
const ALLOWED_DIRECTIONS = new Set(['up', 'down', 'left', 'right'])

function assertSafeArgValue(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) {
    throw new BridgeRpcError('INVALID_PARAMS', `${field} must be a non-empty string`)
  }
  if (value.includes('\0') || value.startsWith('-')) {
    throw new BridgeRpcError('INVALID_PARAMS', `${field} contains disallowed characters`)
  }
  return value
}

function optionalSafeArgValue(value: unknown, field: string, maxLen: number): string | null {
  if (value === undefined || value === null || value === '') return null
  return assertSafeArgValue(value, field, maxLen)
}

function sanitizePreview(text: string, maxLen = 120): string {
  const cleaned = Array.from(text, (ch) => {
    const code = ch.charCodeAt(0)
    return code < 32 || code === 127 ? ' ' : ch
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen)}…`
}

function defaultRunCommand(
  binary: string,
  args: string[],
  opts: { timeoutMs: number; onSpawn?: (child: ChildProcess) => void },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
    opts.onSpawn?.(child)

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let stdoutBytes = 0
    let stderrBytes = 0

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      reject(new BridgeRpcError('TIMEOUT', `agent-desktop timed out after ${opts.timeoutMs}ms`))
    }, opts.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          reject(new BridgeRpcError('INTERNAL_ERROR', 'agent-desktop output exceeded limit'))
        }
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < 16_384) {
        stderrChunks.push(chunk)
        stderrBytes += chunk.length
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        reject(
          new BridgeRpcError(
            'CAPABILITY_UNAVAILABLE',
            `agent-desktop binary not found (${binary}). Install agent-desktop to enable GUI automation.`,
          ),
        )
        return
      }
      reject(new BridgeRpcError('INTERNAL_ERROR', `Failed to run agent-desktop: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        exitCode: code ?? -1,
      })
    })
  })
}

export class GuiAutomationAdapter {
  private readonly policy: PolicyEngine
  private readonly opts: GuiAdapterOptions
  private readonly platform: NodeJS.Platform
  private readonly activeChildren = new Map<string, ChildProcess>()
  private readonly inFlightRequests = new Set<string>()
  private readonly cancelledRequests = new Set<string>()
  private epoch = 0
  private enabled: boolean
  private binaryPath: string | null = null
  private available = false

  constructor(policy: PolicyEngine, opts: GuiAdapterOptions = {}) {
    this.policy = policy
    this.opts = opts
    this.platform = opts.platform ?? process.platform
    this.binaryPath = this.resolveBinaryPath()
    this.available = this.binaryPath !== null
    this.enabled = Boolean(opts.enabled && this.available)
  }

  private resolveBinaryPath(): string | null {
    if (this.opts.binaryPath) return this.opts.binaryPath
    const envBin = process.env.CUBEPLEX_AGENT_DESKTOP_BIN?.trim()
    if (envBin) return envBin

    const exeNames =
      this.platform === 'win32'
        ? ['cubeplex-agent-desktop.exe', 'agent-desktop.exe']
        : ['cubeplex-agent-desktop', 'agent-desktop']
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (resourcesPath) {
      for (const exeName of exeNames) {
        const bundled = path.join(resourcesPath, 'bin', exeName)
        if (fs.existsSync(bundled)) return bundled
      }
    }

    const pathEnv = process.env.PATH ?? ''
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue
      for (const exeName of exeNames) {
        const candidate = path.join(dir, exeName)
        if (fs.existsSync(candidate)) return candidate
      }
    }
    return null
  }

  isEnabled(): boolean {
    return this.enabled && this.available && !this.policy.isKillSwitchActive()
  }

  setEnabled(next: boolean): void {
    const target = next && this.available
    if (this.enabled === target) return
    this.enabled = target
    if (!target) {
      this.killAll()
    }
    this.opts.onStateChanged?.()
  }

  refreshAvailability(): GuiBridgeState {
    this.binaryPath = this.resolveBinaryPath()
    this.available = this.binaryPath !== null
    if (!this.available && this.enabled) {
      this.enabled = false
      this.killAll()
    }
    this.opts.onStateChanged?.()
    return this.getSnapshot()
  }

  getSnapshot(): GuiBridgeState {
    const permissions = this.opts.checkPermissions?.() ?? {
      accessibility: 'unknown' as GuiPermissionStatus,
      screenRecording: 'unknown' as GuiPermissionStatus,
    }
    return {
      enabled: this.enabled,
      available: this.available,
      binaryPath: this.binaryPath,
      permissions,
    }
  }

  cancel(requestId: string): void {
    if (this.inFlightRequests.has(requestId)) {
      this.cancelledRequests.add(requestId)
    }
    const child = this.activeChildren.get(requestId)
    if (child) {
      this.activeChildren.delete(requestId)
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }

  killAll(): void {
    this.epoch += 1
    for (const id of this.inFlightRequests) {
      this.cancelledRequests.add(id)
    }
    for (const [id, child] of this.activeChildren.entries()) {
      this.cancelledRequests.add(id)
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      this.activeChildren.delete(id)
    }
  }

  private assertNotAborted(requestId: string, startEpoch: number): void {
    if (
      this.epoch !== startEpoch ||
      this.policy.isKillSwitchActive() ||
      !this.enabled ||
      this.cancelledRequests.has(requestId)
    ) {
      throw new BridgeRpcError('CANCELLED', 'GUI action cancelled or aborted')
    }
  }

  private assertOsPermission(method: string): void {
    const perms = this.opts.checkPermissions?.()
    if (!perms) return
    if (method === 'screenshot') {
      if (perms.screenRecording === 'denied') {
        this.opts.onStateChanged?.()
        throw new BridgeRpcError(
          'PERMISSION_DENIED',
          'macOS Screen Recording permission is denied. Grant access in System Settings -> Privacy & Security -> Screen Recording.',
        )
      }
      return
    }
    if (perms.accessibility === 'denied') {
      this.opts.onStateChanged?.()
      throw new BridgeRpcError(
        'PERMISSION_DENIED',
        'macOS Accessibility permission is denied. Grant access in System Settings -> Privacy & Security -> Accessibility.',
      )
    }
  }

  private async ensureInteractiveApproval(
    requestId: string,
    startEpoch: number,
    riskLevel: 'L1' | 'L2',
    method: string,
    target: string,
    summary: string,
  ): Promise<void> {
    const mode = this.policy.getApprovalMode()
    if (riskLevel === 'L1' ? mode !== 'ask' : mode === 'full_auto') return
    if (!this.opts.requestApproval) {
      throw new BridgeRpcError(
        'PERMISSION_DENIED',
        `Approval handler unavailable for gui.${method}`,
      )
    }
    const approved = await this.opts.requestApproval({
      riskLevel,
      namespace: 'gui',
      method,
      target,
      summary,
      isStale: () =>
        this.epoch !== startEpoch ||
        this.policy.isKillSwitchActive() ||
        !this.enabled ||
        this.cancelledRequests.has(requestId),
    })
    this.assertNotAborted(requestId, startEpoch)
    if (!approved) {
      throw new BridgeRpcError('PERMISSION_DENIED', `User denied gui.${method}`)
    }
  }

  private async execAgentDesktop(
    requestId: string,
    startEpoch: number,
    args: string[],
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<{ stdout: string; stderr: string }> {
    this.assertNotAborted(requestId, startEpoch)
    const binary = this.binaryPath ?? this.resolveBinaryPath()
    if (!binary) {
      throw new BridgeRpcError(
        'CAPABILITY_UNAVAILABLE',
        'agent-desktop binary is not installed on this device.',
      )
    }
    const runner = this.opts.runCommand ?? defaultRunCommand
    try {
      const res = await runner(binary, args, {
        timeoutMs,
        onSpawn: (child) => {
          if (
            this.epoch !== startEpoch ||
            this.cancelledRequests.has(requestId) ||
            this.policy.isKillSwitchActive()
          ) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
            return
          }
          this.activeChildren.set(requestId, child)
        },
      })
      this.assertNotAborted(requestId, startEpoch)
      if (res.exitCode !== 0) {
        const trimmedOut = res.stdout.trim()
        if (trimmedOut.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmedOut) as {
              error?: {
                code?: string
                message?: string
                suggestion?: string
                details?: Record<string, unknown>
              }
            }
            if (parsed.error && typeof parsed.error === 'object') {
              const rawCode = String(parsed.error.code ?? 'INTERNAL_ERROR')
              const mappedCode =
                rawCode === 'PERM_DENIED' || rawCode === 'POLICY_DENIED'
                  ? 'PERMISSION_DENIED'
                  : rawCode === 'INVALID_ARGS'
                    ? 'INVALID_PARAMS'
                    : rawCode
              const baseMsg = String(
                parsed.error.message || `agent-desktop exited with status ${res.exitCode}`,
              )
              const fullMsg = parsed.error.suggestion
                ? `${baseMsg} (${parsed.error.suggestion})`
                : baseMsg
              throw new BridgeRpcError(mappedCode, fullMsg, parsed.error.details ?? {})
            }
          } catch (err) {
            if (err instanceof BridgeRpcError) throw err
          }
        }
        const msg = res.stderr.trim() || `agent-desktop exited with status ${res.exitCode}`
        throw new BridgeRpcError('INTERNAL_ERROR', msg)
      }
      return { stdout: res.stdout, stderr: res.stderr }
    } finally {
      this.activeChildren.delete(requestId)
    }
  }

  async handle(
    requestId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.policy.isKillSwitchActive()) {
      throw new BridgeRpcError('PERMISSION_DENIED', 'Local bridge kill switch is active')
    }
    if (!this.enabled) {
      throw new BridgeRpcError(
        'PERMISSION_DENIED',
        'Computer control is disabled on this device. Enable it in the Computer tab.',
      )
    }
    this.assertOsPermission(method)

    const startEpoch = this.epoch
    this.inFlightRequests.add(requestId)
    try {
      switch (method) {
        case 'list_windows': {
          const { stdout } = await this.execAgentDesktop(requestId, startEpoch, ['list-windows'])
          try {
            const parsed = JSON.parse(stdout) as unknown
            if (Array.isArray(parsed)) {
              return { windows: parsed }
            }
            if (parsed && typeof parsed === 'object') {
              const obj = parsed as Record<string, unknown>
              if (Array.isArray(obj.data)) return { windows: obj.data }
              if (Array.isArray(obj.windows)) return { windows: obj.windows }
            }
            return { windows: [] }
          } catch {
            return { windows: [], raw: stdout.trim() }
          }
        }

        case 'snapshot': {
          const args = ['snapshot']
          const app = optionalSafeArgValue(params.app, 'app', 128)
          const windowId = optionalSafeArgValue(params.window_id, 'window_id', 64)
          const maxDepth =
            typeof params.max_depth === 'number' &&
            Number.isInteger(params.max_depth) &&
            params.max_depth >= 1 &&
            params.max_depth <= 20
              ? params.max_depth
              : 6
          if (app) args.push('--app', app)
          if (windowId) args.push('--window-id', windowId)
          args.push('--max-depth', String(maxDepth))
          const { stdout } = await this.execAgentDesktop(requestId, startEpoch, args)
          try {
            const parsed = JSON.parse(stdout) as Record<string, unknown>
            if (parsed && typeof parsed === 'object' && typeof parsed.data === 'string') {
              return { snapshot: parsed.data }
            }
            if (
              parsed &&
              typeof parsed === 'object' &&
              parsed.data &&
              typeof parsed.data === 'object'
            ) {
              return { snapshot: JSON.stringify(parsed.data) }
            }
          } catch {
            // Plain-text snapshot output.
          }
          return { snapshot: stdout }
        }

        case 'screenshot': {
          const args = ['screenshot']
          const app = optionalSafeArgValue(params.app, 'app', 128)
          const windowId = optionalSafeArgValue(params.window_id, 'window_id', 64)
          if (app) args.push('--app', app)
          if (windowId) args.push('--window-id', windowId)
          const { stdout } = await this.execAgentDesktop(
            requestId,
            startEpoch,
            args,
            SCREENSHOT_TIMEOUT_MS,
          )
          const trimmed = stdout.trim()
          let imageB64 = trimmed
          let mimeType = 'image/png'
          const meta: Record<string, unknown> = {}
          if (trimmed.startsWith('{')) {
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>
              const dataObj =
                parsed.data && typeof parsed.data === 'object'
                  ? (parsed.data as Record<string, unknown>)
                  : parsed
              if (typeof dataObj.data === 'string') {
                imageB64 = dataObj.data
              } else if (typeof dataObj.image_b64 === 'string') {
                imageB64 = dataObj.image_b64
              } else if (typeof parsed.data === 'string') {
                imageB64 = parsed.data
              } else {
                throw new BridgeRpcError(
                  'INTERNAL_ERROR',
                  'agent-desktop screenshot JSON missing image data',
                )
              }
              if (typeof dataObj.mime_type === 'string' && dataObj.mime_type.trim()) {
                mimeType = dataObj.mime_type.trim()
              }
              for (const numKey of ['logical_width', 'logical_height', 'scale_factor'] as const) {
                const val = dataObj[numKey]
                if (typeof val === 'number' && Number.isFinite(val)) {
                  meta[numKey] = val
                }
              }
              for (const strKey of ['app', 'window_id'] as const) {
                const val = dataObj[strKey]
                if (typeof val === 'string' && val.trim()) {
                  meta[strKey] = val.trim()
                }
              }
            } catch (err) {
              if (err instanceof BridgeRpcError) throw err
              throw new BridgeRpcError(
                'INTERNAL_ERROR',
                'Failed to parse agent-desktop screenshot JSON output',
              )
            }
          }
          return { image_b64: imageB64, mime_type: mimeType, ...meta }
        }

        case 'click': {
          const ref = optionalSafeArgValue(params.ref, 'ref', 64)
          const headed = params.headed === true
          const hasCoords =
            typeof params.x === 'number' &&
            typeof params.y === 'number' &&
            Number.isInteger(params.x) &&
            Number.isInteger(params.y) &&
            params.x >= 0 &&
            params.y >= 0
          if (!ref && !hasCoords) {
            throw new BridgeRpcError('INVALID_PARAMS', 'click requires either ref or (x, y)')
          }
          const target = ref ?? `(${String(params.x)},${String(params.y)})`
          await this.ensureInteractiveApproval(
            requestId,
            startEpoch,
            'L2',
            'click',
            target,
            `Click ${target}${headed || !ref ? ' (headed cursor)' : ' (background)'}`,
          )
          const args = ref
            ? ['click', ref, ...(headed ? ['--headed'] : [])]
            : ['mouse-click', '--xy', `${String(params.x)},${String(params.y)}`, '--headed']
          await this.execAgentDesktop(requestId, startEpoch, args)
          return { ok: true }
        }

        case 'type': {
          if (typeof params.text !== 'string' || params.text.length > 16_384) {
            throw new BridgeRpcError('INVALID_PARAMS', 'text must be a string <= 16384 chars')
          }
          if (params.text.includes('\0')) {
            throw new BridgeRpcError('INVALID_PARAMS', 'text must not contain null bytes')
          }
          const ref = assertSafeArgValue(params.ref, 'ref', 64)
          const headed = params.headed === true
          const preview = sanitizePreview(params.text)
          await this.ensureInteractiveApproval(
            requestId,
            startEpoch,
            'L2',
            'type',
            ref,
            `Type ${params.text.length} chars into ${ref}:\n"${preview}"`,
          )
          const args = ['type', ref]
          if (headed) args.push('--headed')
          args.push('--', params.text)
          await this.execAgentDesktop(requestId, startEpoch, args)
          return { ok: true }
        }

        case 'press_key': {
          const key = assertSafeArgValue(params.key, 'key', 64)
          const app = optionalSafeArgValue(params.app, 'app', 128)
          const windowId = optionalSafeArgValue(params.window_id, 'window_id', 64)
          const headed = params.headed === true || (!app && !windowId)
          await this.ensureInteractiveApproval(
            requestId,
            startEpoch,
            'L2',
            'press_key',
            key,
            `Press key ${key}${app ? ` in ${app}` : ''}${headed ? ' (headed)' : ''}`,
          )
          const args = ['press', key]
          if (app) args.push('--app', app)
          if (windowId) args.push('--window-id', windowId)
          if (headed) args.push('--headed')
          await this.execAgentDesktop(requestId, startEpoch, args)
          return { ok: true }
        }

        case 'scroll': {
          const direction =
            typeof params.direction === 'string' && ALLOWED_DIRECTIONS.has(params.direction)
              ? params.direction
              : null
          if (!direction) {
            throw new BridgeRpcError('INVALID_PARAMS', 'direction must be up, down, left, or right')
          }
          const amount =
            typeof params.amount === 'number' &&
            Number.isInteger(params.amount) &&
            params.amount >= 1 &&
            params.amount <= 50
              ? params.amount
              : 3
          const ref = assertSafeArgValue(params.ref, 'ref', 64)
          await this.ensureInteractiveApproval(
            requestId,
            startEpoch,
            params.headed === true ? 'L2' : 'L1',
            'scroll',
            ref,
            `Scroll ${ref} ${direction} (${amount})`,
          )
          const args = ['scroll', ref, '--direction', direction, '--amount', String(amount)]
          await this.execAgentDesktop(requestId, startEpoch, args)
          return { ok: true }
        }

        case 'focus_window': {
          const app = assertSafeArgValue(params.app, 'app', 128)
          const windowId = optionalSafeArgValue(params.window_id, 'window_id', 64)
          await this.ensureInteractiveApproval(
            requestId,
            startEpoch,
            'L2',
            'focus_window',
            app,
            `Focus window for ${app}`,
          )
          const args = ['focus-window', '--app', app]
          if (windowId) args.push('--window-id', windowId)
          args.push('--headed')
          await this.execAgentDesktop(requestId, startEpoch, args)
          return { ok: true }
        }

        default:
          throw new BridgeRpcError('INVALID_PARAMS', `Unsupported gui method: ${method}`)
      }
    } finally {
      this.inFlightRequests.delete(requestId)
      this.cancelledRequests.delete(requestId)
    }
  }
}
