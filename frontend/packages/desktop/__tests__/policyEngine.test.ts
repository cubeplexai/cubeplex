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
    fs.rmSync(dir, { recursive: true, force: true })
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
    fs.symlinkSync(outside, escapeLink)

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

    const validFile = engine.evaluatePath(path.join(workspace, 'src', 'index.ts'), 'L1')
    expect(validFile.allowed).toBe(true)
    expect(validFile.requiresApproval).toBe(false)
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

  it('supports bounded FS read/write and blocks operations while kill switch is active', async () => {
    const workspace = makeTempDir('cubeplex-fs-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-h-') })
    engine.addRoot(workspace)
    const runner = new FsRunner(engine)

    const filePath = path.join(workspace, 'hello.txt')
    await runner.handle('write_bytes', {
      path: filePath,
      content_b64: Buffer.from('hello desktop').toString('base64'),
    })
    expect(runner.getChangedFiles()[0]?.path).toBe(fs.realpathSync(filePath))

    const readRes = await runner.handle('read_text', { path: filePath })
    expect(readRes.content).toBe('hello desktop')

    engine.activateKillSwitch()
    await expect(runner.handle('read_text', { path: filePath })).rejects.toThrow(/Kill switch/i)

    engine.resetKillSwitch()
    const readAgain = await runner.handle('read_text', { path: filePath })
    expect(readAgain.content).toBe('hello desktop')
  })

  it('terminates running shell commands promptly when killAll is triggered', async () => {
    const workspace = makeTempDir('cubeplex-sh-')
    const engine = new PolicyEngine({ homeDir: makeTempDir('cubeplex-h-') })
    engine.addRoot(workspace)
    const shellRunner = new ShellRunner(engine)

    const ok = await shellRunner.execute('req-ok', {
      command: 'echo cubeplex-local',
      cwd: workspace,
    })
    expect(String(ok.output)).toContain('cubeplex-local')
    expect(ok.exit_code).toBe(0)

    const start = Date.now()
    const longPromise = shellRunner.execute('req-sleep', {
      command: 'sleep 30',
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
