import { describe, expect, it } from 'vitest'
import {
  BLOCKED_WINDOWS_ENV_KEYS,
  buildWindowsSensitivePaths,
  buildWindowsShellArgs,
  isUnsafeWindowsPath,
} from '../electron/bridge/windowsUtils'

describe('Windows Desktop Support utilities', () => {
  it('blocks Windows reserved device names, ADS, and UNC/device prefixes', () => {
    expect(isUnsafeWindowsPath('\\\\server\\share\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('\\\\?\\C:\\Users\\alice\\file.txt')).toBe(true)
    expect(isUnsafeWindowsPath('\\\\.\\PhysicalDrive0')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\CON')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\nul.txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\COM1\\log.txt')).toBe(true)
    expect(isUnsafeWindowsPath('C:\\Projects\\demo\\notes.txt:hidden.exe')).toBe(true)

    expect(isUnsafeWindowsPath('C:\\Users\\alice\\projects\\app\\index.ts')).toBe(false)
    expect(isUnsafeWindowsPath('D:/work/cubeplex/README.md')).toBe(false)
  })

  it('includes Windows DPAPI, Credentials, and Edge/Chrome profiles in sensitive paths', () => {
    const paths = buildWindowsSensitivePaths('C:\\Users\\alice')
    expect(paths.some((p) => p.includes('Microsoft\\Protect'))).toBe(true)
    expect(paths.some((p) => p.includes('Microsoft\\Credentials'))).toBe(true)
    expect(paths.some((p) => p.includes('Microsoft\\Edge\\User Data'))).toBe(true)
    expect(paths.some((p) => p.includes('Google\\Chrome\\User Data'))).toBe(true)
  })

  it('builds non-interactive PowerShell arguments and blocks dangerous Windows env keys', () => {
    const args = buildWindowsShellArgs('Get-ChildItem')
    expect(args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'Get-ChildItem',
    ])
    expect(BLOCKED_WINDOWS_ENV_KEYS.has('COMSPEC')).toBe(true)
    expect(BLOCKED_WINDOWS_ENV_KEYS.has('PSMODULEPATH')).toBe(true)
    expect(BLOCKED_WINDOWS_ENV_KEYS.has('SYSTEMROOT')).toBe(true)
  })
})
