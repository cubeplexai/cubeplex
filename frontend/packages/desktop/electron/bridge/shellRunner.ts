import { spawn, type ChildProcess } from 'node:child_process'
import { BridgeRpcError } from './fsRunner'
import type { PolicyEngine } from './policyEngine'

const MAX_OUTPUT_BYTES = 512 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' })
    } else {
      // Negative PID targets the entire detached process group on POSIX.
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Already exited.
    }
  }
}

export class ShellRunner {
  private readonly policy: PolicyEngine
  private active = new Map<string, ChildProcess>()

  constructor(policy: PolicyEngine) {
    this.policy = policy
  }

  cancel(requestId: string): void {
    const child = this.active.get(requestId)
    if (child) {
      killProcessTree(child)
      this.active.delete(requestId)
    }
  }

  killAll(): void {
    for (const [reqId, child] of this.active.entries()) {
      killProcessTree(child)
      this.active.delete(reqId)
    }
  }

  async execute(
    requestId: string,
    params: Record<string, unknown>,
    onChunk?: (stream: 'stdout' | 'stderr', data: string) => void,
  ): Promise<Record<string, unknown>> {
    const command = String(params.command ?? '').trim()
    if (!command) {
      throw new BridgeRpcError('INVALID_PARAMS', 'Command must not be empty')
    }

    const decision = this.policy.evaluateShell(
      typeof params.cwd === 'string' ? params.cwd : undefined,
    )
    if (!decision.allowed || !decision.canonicalPath) {
      throw new BridgeRpcError(
        decision.denyCode ?? 'PERMISSION_DENIED',
        decision.reason ?? 'Shell execution denied by local policy',
      )
    }

    const timeoutMs =
      typeof params.timeout_ms === 'number' && params.timeout_ms >= 1_000
        ? Math.min(params.timeout_ms, 595_000)
        : DEFAULT_TIMEOUT_MS

    const extraEnvs: Record<string, string> = {}
    if (params.envs && typeof params.envs === 'object') {
      for (const [k, v] of Object.entries(params.envs as Record<string, unknown>)) {
        if (typeof v === 'string') extraEnvs[k] = v
      }
    }

    const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
    const shellArgs =
      process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command]

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn(shellBin, shellArgs, {
        cwd: decision.canonicalPath,
        env: { ...process.env, ...extraEnvs },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      this.active.set(requestId, child)
      let output = ''
      let truncated = false
      let settled = false

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        killProcessTree(child)
        this.active.delete(requestId)
        reject(new BridgeRpcError('RPC_TIMEOUT', `Command timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const appendChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        const text = chunk.toString('utf-8')
        if (output.length + text.length <= MAX_OUTPUT_BYTES) {
          output += text
        } else if (!truncated) {
          output += text.slice(0, Math.max(0, MAX_OUTPUT_BYTES - output.length))
          output += '\n[output truncated]'
          truncated = true
        }
        onChunk?.(stream, text)
      }

      child.stdout?.on('data', (chunk: Buffer) => appendChunk('stdout', chunk))
      child.stderr?.on('data', (chunk: Buffer) => appendChunk('stderr', chunk))

      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.active.delete(requestId)
        reject(new BridgeRpcError('INTERNAL_ERROR', err.message))
      })

      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.active.delete(requestId)
        if (this.policy.isKillSwitchActive()) {
          reject(new BridgeRpcError('USER_ABORTED', 'Aborted by user kill switch'))
          return
        }
        resolve({
          output,
          exit_code: code ?? -1,
        })
      })
    })
  }
}
