import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import { sanitizeExtraEnvs } from '../electron/bridge/shellRunner'
import { buildWindowsShellArgs, isUnsafeWindowsPath } from '../electron/bridge/windowsUtils'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Windows Desktop Support invariants', () => {
  it('blocks Windows reserved device names, drive-relative paths, ADS, and UNC/device prefixes', () => {
    expect(isUnsafeWindowsPath('\\\\server\\share\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('/\\attacker.com\\share\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('\\/attacker.com/share/file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('/\\?\\C:\\Users\\alice\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('\\\\?\\C:\\Users\\alice\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('\\\\.\\PhysicalDrive0')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Users\\alice\\.ssh.\\authorized_keys')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Users\\alice\\NTUSER.DAT.')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Users\\alice\\file ')).toBe(true)
    expect(isUnsafeWindowsPath('C:CON')).toBe(true)
    expect(isUnsafeWindowsPath('C:secret.txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CON')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CON .')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CON .txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CONIN$')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CONOUT$')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\nul.txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\COM1\\log.txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\notes.txt:hidden.exe')).toBe(true)

    expect(isUnsafeWindowsPath('C:\\Users\\alice\\projects\\app\\index.ts')).toBe(false)
    expect(isUnsafeWindowsPath('D:/work/cubeplex/README.md')).toBe(false)
  })

  it('enforces Windows unsafe path and sensitive path denylist inside PolicyEngine', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-win-home-'))
    tempDirs.push(fakeHome)
    const credsDir = path.join(fakeHome, 'AppData', 'Local', 'Microsoft', 'Credentials')
    fs.mkdirSync(credsDir, { recursive: true })

    const engine = new PolicyEngine({ platform: 'win32', homeDir: fakeHome })
    engine.setApprovalMode('full_auto')
    engine.addRoot(fakeHome, 'Home')

    expect(engine.evaluatePath('C:CON', 'L0')).toMatchObject({
      allowed: false,
      denyCode: 'INVALID_PATH',
    })
    expect(engine.evaluatePath(path.join(fakeHome, 'CON .'), 'L0')).toMatchObject({
      allowed: false,
      denyCode: 'INVALID_PATH',
    })
    expect(engine.evaluatePath(path.join(credsDir, 'vault'), 'L0')).toMatchObject({
      allowed: false,
      denyCode: 'SENSITIVE_PATH_DENIED',
    })
    expect(engine.evaluatePath('/\\attacker.com\\share\\x', 'L0')).toMatchObject({
      allowed: false,
      denyCode: 'INVALID_PATH',
    })
    expect(
      engine.evaluatePath(path.join(fakeHome, '.ssh.', 'authorized_keys'), 'L1'),
    ).toMatchObject({
      allowed: false,
      denyCode: 'INVALID_PATH',
    })
    expect(engine.evaluatePath(path.join(fakeHome, 'NTUSER.DAT.'), 'L1')).toMatchObject({
      allowed: false,
      denyCode: 'INVALID_PATH',
    })
  })

  it('builds non-interactive PowerShell arguments with UTF-8 + LASTEXITCODE and strips dangerous Windows/CLR env keys', () => {
    const args = buildWindowsShellArgs('Get-ChildItem # trailing comment')
    expect(args.slice(0, 5)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ])
    const lines = args[5].split('\n')
    expect(lines).toContain('$__utf8 = [System.Text.UTF8Encoding]::new($false)')
    expect(lines).toContain('$OutputEncoding = $__utf8')
    expect(lines).toContain('try { [Console]::OutputEncoding = $__utf8 } catch {}')
    expect(lines).toContain('Get-ChildItem # trailing comment')
    expect(lines.indexOf('$__ok = $?')).toBeGreaterThan(
      lines.indexOf('Get-ChildItem # trailing comment'),
    )
    expect(lines.indexOf('if (-not $__ok) { exit 1 }')).toBeGreaterThan(
      lines.indexOf('if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'),
    )

    const sanitized = sanitizeExtraEnvs({
      SAFE_KEY: 'ok',
      COMSPEC: 'C:\\evil.exe',
      PSMODULEPATH: 'C:\\evil',
      COR_ENABLE_PROFILING: '1',
      COR_PROFILER: '{evil}',
      COMPLUS_Version: 'v4.0',
      CORECLR_ENABLE_PROFILING: '1',
      CORECLR_PROFILER_PATH: 'C:\\evil.dll',
      DOTNET_STARTUP_HOOKS: 'evil.dll',
      DOTNET_ADDITIONAL_DEPS: 'C:\\evil.deps.json',
    })
    expect(sanitized).toEqual({ SAFE_KEY: 'ok' })
  })
})
