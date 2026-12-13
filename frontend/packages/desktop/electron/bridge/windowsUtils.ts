import path from 'node:path'

const WINDOWS_RESERVED_BASENAME_RE =
  /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(\s*\..*)?$/i

export const BLOCKED_WINDOWS_ENV_KEYS = new Set([
  'COMSPEC',
  'PATHEXT',
  'PSMODULEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'COR_ENABLE_PROFILING',
  'COR_PROFILER',
  'COR_PROFILER_PATH',
  'DOTNET_STARTUP_HOOKS',
])

export function isBlockedWindowsEnvKey(upperKey: string): boolean {
  return (
    BLOCKED_WINDOWS_ENV_KEYS.has(upperKey) ||
    upperKey.startsWith('COMPLUS_') ||
    upperKey.startsWith('CORECLR_') ||
    upperKey.startsWith('DOTNET_')
  )
}

/**
 * Returns true if a path uses Windows UNC/device prefixes (`\\?\`, `\\.\`, `\\server\`),
 * drive-relative paths (`C:foo`), Alternate Data Streams (`file.txt:stream`), or reserved
 * DOS/console device names (`CON`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`..`COM9`, `LPT1`..`LPT9`).
 */
export function isUnsafeWindowsPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true
  if (/^[\\/]{2}/.test(rawPath)) return true

  // Check Alternate Data Streams and drive-relative paths:
  // colon is allowed only at index 1 as `<Drive>:\` or `<Drive>:/`.
  const colonIdx = rawPath.indexOf(':')
  if (colonIdx !== -1) {
    const isDriveRooted =
      colonIdx === 1 &&
      /^[A-Za-z]$/.test(rawPath[0]) &&
      rawPath.length >= 3 &&
      (rawPath[2] === '\\' || rawPath[2] === '/')
    if (!isDriveRooted || rawPath.indexOf(':', 2) !== -1) {
      return true
    }
  }

  const segments = rawPath.split(/[\\/]+/).filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
    // Win32 silently strips trailing dots and spaces, which can bypass
    // sensitive-path checks on dangling paths (e.g. `.ssh.` or `NTUSER.DAT.`).
    if (seg !== '.' && seg !== '..' && /[. ]$/.test(seg)) {
      return true
    }
    const normalized = seg.trim().replace(/[. ]+$/, '')
    if (WINDOWS_RESERVED_BASENAME_RE.test(normalized)) {
      return true
    }
  }
  return false
}

export function resolveWindowsSystemBinary(
  relativeUnderSystem32: string,
  fallback: string,
): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR
  if (!sysRoot) return fallback
  return path.win32.join(sysRoot, 'System32', relativeUnderSystem32)
}

export function buildWindowsShellArgs(command: string): string[] {
  const wrapped = [
    '$__utf8 = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = $__utf8',
    'try { [Console]::OutputEncoding = $__utf8 } catch {}',
    '$global:LASTEXITCODE = 0',
    command,
    '$__ok = $?',
    'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
    'if (-not $__ok) { exit 1 }',
  ].join('\n')
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapped]
}
