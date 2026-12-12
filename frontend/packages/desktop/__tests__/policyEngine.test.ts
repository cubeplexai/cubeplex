import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsRunner } from '../electron/bridge/fsRunner'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import { ShellRunner } from '../electron/bridge/shellRunner'

const tempDirs: string[] = []

function makeTempDir(prefix = 'cubeplex-policy-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('PolicyEngine, FsRunner & ShellRunner', () => {
  it('blocks ../ traversal, symlink escapes, and sensitive paths even in full_auto mode', () => {
    const fakeHome = makeTempDir('cubeplex-home-')
    const workspace = path.join(fakeHome, 'projects', 'demo')
    const outside = makeTempDir('cubeplex-outside-')
    const sshDir = path.join(fakeHome, '.ssh')
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(sshDir, { recursive: true })
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'SECRET')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE')

    const escapeLink = path.join(workspace, 'escape-link')
    fs.symlinkSync(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')

    const engine = new PolicyEngine({ homeDir: fakeHome })
    engine.setApprovalMode('full_auto')
    engine.addRoot(fakeHome, 'Home')

    // Sensitive ~/.ssh is denied even when $HOME is authorized and mode is full_auto.
    const sshDecision = engine.evaluatePath(path.join(sshDir, 'id_rsa'), 'L0')
    expect(sshDecision.allowed).toBe(false)
    expect(sshDecision.denyCode).toBe('SENSITIVE_PATH_DENIED')

    // Replace root with workspace only to verify traversal & symlink escape.
    for (const r of engine.listRoots()) engine.removeRoot(r.id)
    engine.addRoot(workspace, 'Demo')

    const traversal = engine.evaluatePath(path.join(workspace, '..', '..', '.ssh', 'id_rsa'), 'L0')
    expect(traversal.allowed).toBe(false)

    const symlinkEscape = engine.evaluatePath(path.join(escapeLink, 'secret.txt'), 'L0')
    expect(symlinkEscape.allowed).toBe(false)
    expect(symlinkEscape.denyCode).toBe('PATH_OUT_OF_SCOPE')

    // Dangling symlink pointing to a non-existent file outside root is also blocked.
    const danglingLink = path.join(workspace, 'dangling-out.txt')
    try {
      fs.symlinkSync(path.join(outside, 'created-via-dangling.txt'), danglingLink)
      const danglingDecision = engine.evaluatePath(danglingLink, 'L1')
      expect(danglingDecision.allowed).toBe(false)
      expect(danglingDecision.denyCode).toBe('PATH_OUT_OF_SCOPE')
    } catch (err) {
      // Windows runners without SeCreateSymbolicLinkPrivilege return EPERM for file symlinks.
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') {
        throw err
      }
    }

    // Sensitive directories cannot be added as authorized roots.
    expect(() => engine.addRoot(sshDir)).toThrow(/Sensitive directory/i)

    const validFile = engine.evaluatePath(path.join(workspace, 'src', 'index.ts'), 'L1')
    expect(validFile.allowed).toBe(true)
    expect(validFile.requiresApproval).toBe(false)

    // >40-hop dangling symlink chain ending in outside target must fail closed with INVALID_PATH.
    const chainDir = path.join(workspace, 'chain')
    fs.mkdirSync(chainDir, { recursive: true })
    fs.symlinkSync(path.join(outside, 'dangling-chain-target.txt'), path.join(chainDir, 's45'))
    for (let i = 44; i >= 0; i -= 1) {
      fs.symlinkSync(path.join(chainDir, `s${i + 1}`), path.join(chainDir, `s${i}`))
    }
    const chainDecision = engine.evaluatePath(path.join(chainDir, 's0'), 'L0')
    expect(chainDecision.allowed).toBe(false)
    expect(chainDecision.denyCode).toBe('INVALID_PATH')
  })

  it('enforces L0/L1/L2 approval matrix across ask, trust_session, and full_auto', () => {
    const workspace = makeTempDir('cubeplex-ws-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-h-') })
    engine.addRoot(workspace)
    const target = path.join(workspace, 'notes.md')

    engine.setApprovalMode('ask')
    expect(engine.evaluatePath(target, 'L0').requiresApproval).toBe(false)
    expect(engine.evaluatePath(target, 'L1').requiresApproval).toBe(true)
    expect(engine.evaluateShell(workspace).requiresApproval).toBe(true)

    engine.setApprovalMode('trust_session')
    expect(engine.evaluatePath(target, 'L0').requiresApproval).toBe(false)
    expect(engine.evaluatePath(target, 'L1').requiresApproval).toBe(false)
    expect(engine.evaluateShell(workspace).requiresApproval).toBe(true)

    engine.setApprovalMode('full_auto')
    expect(engine.evaluatePath(target, 'L0').requiresApproval).toBe(false)
    expect(engine.evaluatePath(target, 'L1').requiresApproval).toBe(false)
    expect(engine.evaluateShell(workspace).requiresApproval).toBe(false)
  })

  it('supports bounded FS read/write, enforces approval gating, and blocks on kill switch', async () => {
    const workspace = makeTempDir('cubeplex-fs-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-h-') })
    engine.addRoot(workspace)
    let changedNotified = 0
    let approve = false
    const runner = new FsRunner(engine, {
      onChangedFilesUpdated: () => {
        changedNotified += 1
      },
      requestApproval: async () => approve,
    })

    const filePath = path.join(workspace, 'hello.txt')
    // In default 'ask' mode, denied approval blocks write_bytes.
    await expect(
      runner.handle('write_bytes', {
        path: filePath,
        content_b64: Buffer.from('blocked').toString('base64'),
      }),
    ).rejects.toThrow(/denied/i)

    approve = true
    await runner.handle('write_bytes', {
      path: filePath,
      content_b64: Buffer.from('hello desktop').toString('base64'),
    })
    expect(changedNotified).toBe(1)
    expect(runner.getChangedFiles()[0]?.path).toBe(fs.realpathSync(filePath))

    const readRes = await runner.handle('read_text', { path: filePath })
    expect(readRes.content).toBe('hello desktop')

    engine.activateKillSwitch()
    await expect(runner.handle('read_text', { path: filePath })).rejects.toThrow(/Kill switch/i)

    engine.resetKillSwitch()
    const readAgain = await runner.handle('read_text', { path: filePath })
    expect(readAgain.content).toBe('hello desktop')
  })

  it('sanitizes shell envs, handles cancel, and terminates on killAll', async () => {
    const workspace = makeTempDir('cubeplex-sh-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-h-') })
    engine.addRoot(workspace)
    engine.setApprovalMode('full_auto')
    const shellRunner = new ShellRunner(engine)

    const isWin = process.platform === 'win32'
    const echoCmd = isWin
      ? 'Write-Output "$env:SAFE_VAR|$env:LD_PRELOAD"'
      : 'echo "$SAFE_VAR|$LD_PRELOAD"'
    const sleepCmd = isWin ? 'Start-Sleep -Seconds 30' : 'sleep 30'

    const ok = await shellRunner.execute('req-ok', {
      command: echoCmd,
      cwd: workspace,
      envs: { SAFE_VAR: 'cubeplex-local', LD_PRELOAD: '/tmp/evil.so' },
    })
    expect(String(ok.output).trim()).toBe('cubeplex-local|')
    expect(ok.exit_code).toBe(0)

    const cancelPromise = shellRunner.execute('req-cancel', {
      command: sleepCmd,
      cwd: workspace,
    })
    setTimeout(() => shellRunner.cancel('req-cancel'), 60)
    await expect(cancelPromise).rejects.toThrow(/cancelled/i)

    const start = Date.now()
    const longPromise = shellRunner.execute('req-sleep', {
      command: sleepCmd,
      cwd: workspace,
    })
    setTimeout(() => {
      engine.activateKillSwitch()
      shellRunner.killAll()
    }, 80)

    await expect(longPromise).rejects.toThrow(/Aborted by user kill switch/i)
    expect(Date.now() - start).toBeLessThan(2_000)
  })
})
