import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { BridgeRpcError, type ApprovalCallback } from './fsRunner'
import { suggestSafeShellPrefix, type PolicyEngine } from './policyEngine'
import {
  buildWindowsShellArgs,
  isBlockedWindowsEnvKey,
  resolveWindowsSystemBinary,
} from './windowsUtils'

const MAX_OUTPUT_BYTES = 512 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const BLOCKED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'IFS',
  'CDPATH',
  'PS4',
  'PROMPT_COMMAND',
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'OPENSSL_CONF',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
])

export function sanitizeExtraEnvs(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string' || v.includes('\0')) continue
    if (!ENV_KEY_RE.test(k)) continue
    const upper = k.toUpperCase()
    if (
      upper.startsWith('LD_') ||
      upper.startsWith('DYLD_') ||
      BLOCKED_ENV_KEYS.has(upper) ||
      isBlockedWindowsEnvKey(upper)
    ) {
      continue
    }
    out[k] = v
  }
  return out
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const taskkillBin = resolveWindowsSystemBinary('taskkill.exe', 'taskkill')
      const killer = spawn(taskkillBin, ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      })
    } else {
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

interface ActiveExecution {
  child: ChildProcess
  abort: (code: string, message: string) => void
}

export class ShellRunner {
  private readonly policy: PolicyEngine
  private readonly requestApproval?: ApprovalCallback
  private active = new Map<string, ActiveExecution>()
  private pendingApprovals = new Set<string>()
  private cancelledPending = new Set<string>()

  constructor(policy: PolicyEngine, opts?: { requestApproval?: ApprovalCallback }) {
    this.policy = policy
    this.requestApproval = opts?.requestApproval
  }

  cancel(requestId: string): void {
    if (this.pendingApprovals.has(requestId)) {
      this.cancelledPending.add(requestId)
    }
    const entry = this.active.get(requestId)
    if (entry) {
      this.active.delete(requestId)
      entry.abort('RPC_CANCELLED', 'Command cancelled by caller')
    }
  }

  killAll(): void {
    for (const reqId of this.pendingApprovals) {
      this.cancelledPending.add(reqId)
    }
    for (const [reqId, entry] of this.active.entries()) {
      this.active.delete(reqId)
      entry.abort('USER_ABORTED', 'Aborted by user kill switch')
    }
  }

  async execute(
    requestId: string,
    params: Record<string, unknown>,
    onChunk?: (stream: 'stdout' | 'stderr', data: string) => void,
  ): Promise<Record<string, unknown>> {
    if (this.pendingApprovals.has(requestId) || this.active.has(requestId)) {
      throw new BridgeRpcError('INVALID_PARAMS', 'Duplicate in-flight request_id')
    }
    const command = String(params.command ?? '').trim()
    if (!command) {
      throw new BridgeRpcError('INVALID_PARAMS', 'Command must not be empty')
    }

    let decision = this.policy.evaluateShell(
      typeof params.cwd === 'string' ? params.cwd : undefined,
      command,
    )
    if (!decision.allowed || !decision.canonicalPath) {
      throw new BridgeRpcError(
        decision.denyCode ?? 'PERMISSION_DENIED',
        decision.reason ?? 'Shell execution denied by local policy',
      )
    }

    const extraEnvs = sanitizeExtraEnvs(params.envs)

    if (decision.requiresApproval) {
      if (!this.requestApproval) {
        throw new BridgeRpcError(
          'PERMISSION_DENIED',
          'User approval is required for local shell commands in current approval mode',
        )
      }
      const approvedCanonicalPath = decision.canonicalPath
      const suggestedPrefix = suggestSafeShellPrefix(command)
      const envEntries = Object.entries(extraEnvs)
      const envSection =
        envEntries.length > 0
          ? `\nEnv overrides:\n${envEntries.map(([k, v]) => `${k}=${v}`).join('\n')}`
          : ''
      this.pendingApprovals.add(requestId)
      let approved = false
      let wasCancelled = false
      try {
        approved = await this.requestApproval({
          riskLevel: 'L2',
          namespace: 'shell',
          method: 'execute',
          target: approvedCanonicalPath,
          summary: `Run command in ${approvedCanonicalPath}:\n${command}${envSection}`,
          ...(suggestedPrefix
            ? {
                allowRuleSuggestion: {
                  kind: 'shell_prefix' as const,
                  pattern: suggestedPrefix,
                  label: suggestedPrefix,
                },
              }
            : {}),
          isStale: () => this.policy.isKillSwitchActive() || this.cancelledPending.has(requestId),
        })
      } finally {
        this.pendingApprovals.delete(requestId)
        wasCancelled = this.cancelledPending.delete(requestId)
      }
      if (wasCancelled) {
        throw new BridgeRpcError(
          this.policy.isKillSwitchActive() ? 'USER_ABORTED' : 'RPC_CANCELLED',
          this.policy.isKillSwitchActive()
            ? 'Aborted by user kill switch'
            : 'Command cancelled while awaiting approval',
        )
      }
      if (!approved) {
        throw new BridgeRpcError('PERMISSION_DENIED', 'User denied local shell execution')
      }
      if (this.policy.isKillSwitchActive()) {
        throw new BridgeRpcError('USER_ABORTED', 'Aborted by user kill switch')
      }
      decision = this.policy.evaluateShell(
        typeof params.cwd === 'string' ? params.cwd : undefined,
        command,
      )
      if (!decision.allowed || !decision.canonicalPath) {
        throw new BridgeRpcError(
          decision.denyCode ?? 'PERMISSION_DENIED',
          decision.reason ?? 'Shell execution denied by local policy',
        )
      }
      if (decision.canonicalPath !== approvedCanonicalPath) {
        throw new BridgeRpcError(
          'PERMISSION_DENIED',
          'Shell working directory changed while awaiting approval',
        )
      }
    }

    const timeoutMs =
      typeof params.timeout_ms === 'number' && params.timeout_ms >= 1_000
        ? Math.min(params.timeout_ms, 595_000)
        : DEFAULT_TIMEOUT_MS

    const shellBin =
      process.platform === 'win32'
        ? resolveWindowsSystemBinary('WindowsPowerShell\\v1.0\\powershell.exe', 'powershell.exe')
        : '/bin/sh'
    const shellArgs =
      process.platform === 'win32' ? buildWindowsShellArgs(command) : ['-c', command]

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn(shellBin, shellArgs, {
        cwd: decision.canonicalPath,
        env: { ...process.env, ...extraEnvs },
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let output = ''
      let outputBytes = 0
      let truncated = false
      let settled = false
      const decoders: Record<'stdout' | 'stderr', StringDecoder> = {
        stdout: new StringDecoder('utf8'),
        stderr: new StringDecoder('utf8'),
      }

      const settleError = (code: string, message: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.active.delete(requestId)
        killProcessTree(child)
        reject(new BridgeRpcError(code, message))
      }

      const timer = setTimeout(() => {
        settleError('RPC_TIMEOUT', `Command timed out after ${timeoutMs}ms`)
      }, timeoutMs)

      this.active.set(requestId, { child, abort: settleError })

      const appendText = (stream: 'stdout' | 'stderr', text: string) => {
        if (settled || !text) return
        const textBytes = Buffer.byteLength(text, 'utf8')
        if (outputBytes + textBytes <= MAX_OUTPUT_BYTES) {
          output += text
          outputBytes += textBytes
          onChunk?.(stream, text)
        } else if (!truncated) {
          const remainingBytes = Math.max(0, MAX_OUTPUT_BYTES - outputBytes)
          let slice = ''
          let used = 0
          for (const cp of text) {
            const cpBytes = Buffer.byteLength(cp, 'utf8')
            if (used + cpBytes > remainingBytes) break
            slice += cp
            used += cpBytes
          }
          output += slice + '\n[output truncated]'
          outputBytes = MAX_OUTPUT_BYTES
          truncated = true
          if (slice) onChunk?.(stream, slice)
          onChunk?.(stream, '\n[output truncated]')
        }
      }

      child.stdout?.on('data', (chunk: Buffer) =>
        appendText('stdout', decoders.stdout.write(chunk)),
      )
      child.stderr?.on('data', (chunk: Buffer) =>
        appendText('stderr', decoders.stderr.write(chunk)),
      )

      child.on('error', (err) => {
        settleError('INTERNAL_ERROR', err.message)
      })

      child.on('close', (code) => {
        if (settled) return
        appendText('stdout', decoders.stdout.end())
        appendText('stderr', decoders.stderr.end())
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
