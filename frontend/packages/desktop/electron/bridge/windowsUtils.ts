import path from 'node:path'

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export const BLOCKED_WINDOWS_ENV_KEYS = new Set([
  'COMSPEC',
  'PATHEXT',
  'PSMODULEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
])

/**
 * Returns true if a path uses Windows UNC/device prefixes (`\\?\`, `\\.\`, `\\server\`),
 * Alternate Data Streams (`file.txt:stream`), or reserved DOS device names (`CON`, `NUL`, etc.).
 */
export function isUnsafeWindowsPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) return true

  // Check Alternate Data Streams: colon allowed only at drive-letter index 1 (e.g. C:\...).
  const colonIdx = rawPath.indexOf(':')
  if (colonIdx !== -1) {
    const isDrivePrefix = colonIdx === 1 && /^[A-Za-z]$/.test(rawPath[0])
    if (!isDrivePrefix || rawPath.indexOf(':', 2) !== -1) {
      return true
    }
  }

  const segments = rawPath.split(/[\\/]+/).filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg.trim())) {
      return true
    }
  }
  return false
}

export function buildWindowsSensitivePaths(homeDir: string): string[] {
  return [
    path.win32.join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
    path.win32.join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
    path.win32.join(homeDir, 'AppData', 'Local', 'Microsoft', 'Credentials'),
    path.win32.join(homeDir, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
    path.win32.join(homeDir, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'),
    path.win32.join(homeDir, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles'),
    path.win32.join(homeDir, 'NTUSER.DAT'),
  ]
}

export function buildWindowsShellArgs(command: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]
}
