import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_RELAY_PORT = 17832
export const FALLBACK_RELAY_PORT_START = 17833
export const FALLBACK_RELAY_PORT_END = 17842
export const PREFERRED_RELAY_PORTS: readonly number[] = Array.from(
  { length: FALLBACK_RELAY_PORT_END - DEFAULT_RELAY_PORT + 1 },
  (_, idx) => DEFAULT_RELAY_PORT + idx,
)

export const RELAY_CONFIG_FILENAME = 'browser-relay.json'
export const RELAY_ACTIVE_FILENAME = 'browser-relay-active.json'
export const PAIRING_URI_SCHEME = 'cubeplex-pair'
export const NATIVE_MESSAGING_HOST_NAME = 'ai.cubeplex.browser_relay'

export interface RelaySecretCipher {
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string
}

export interface PersistedRelayConfig {
  pairingToken: string
  preferredPort: number
  createdAt: string
  updatedAt: string
}

export interface RelayActiveMetadata {
  port: number
  pid: number
  updatedAt: string
}

export interface ParsedPairingCredentials {
  port: number
  token: string
}

interface StoredRelayConfigFile {
  version: 1
  pairingToken?: string
  encryptedToken?: string
  preferredPort?: number
  createdAt?: string
  updatedAt?: string
}

export type SupportedBrowserTarget = 'chrome' | 'edge' | 'arc' | 'brave' | 'chromium'

export interface NativeMessagingManifest {
  name: string
  description: string
  path: string
  type: 'stdio'
  allowed_origins: string[]
}

export interface NativeMessagingInstallResult {
  installed: Array<{ browser: SupportedBrowserTarget; manifestPath: string }>
  skipped: Array<{ browser: SupportedBrowserTarget; reason: string }>
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

function generatePairingToken(): string {
  return crypto.randomBytes(24).toString('base64url')
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
}

function writeSecretFile(filePath: string, payload: string): void {
  ensurePrivateDir(path.dirname(filePath))
  fs.writeFileSync(filePath, payload, { encoding: 'utf-8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600)
    } catch {
      // Best-effort permission tightening on POSIX filesystems.
    }
  }
}

export function buildCandidatePorts(
  preferredPort?: number,
  fallbackPorts?: readonly number[],
): number[] {
  if (preferredPort === 0) return [0]

  const primary = isValidPort(preferredPort) ? preferredPort : DEFAULT_RELAY_PORT
  const fallbacks = fallbackPorts ?? PREFERRED_RELAY_PORTS.filter((p) => p !== primary)

  const seen = new Set<number>()
  const result: number[] = []
  for (const candidate of [primary, ...fallbacks]) {
    if (isValidPort(candidate) && !seen.has(candidate)) {
      seen.add(candidate)
      result.push(candidate)
    }
  }
  result.push(0)
  return result
}

export function saveRelayConfig(
  dataDir: string,
  config: PersistedRelayConfig,
  opts?: { cipher?: RelaySecretCipher },
): void {
  const filePath = path.join(dataDir, RELAY_CONFIG_FILENAME)
  const stored: StoredRelayConfigFile = {
    version: 1,
    preferredPort: config.preferredPort,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  }
  if (opts?.cipher) {
    stored.encryptedToken = opts.cipher.encrypt(config.pairingToken)
  } else {
    stored.pairingToken = config.pairingToken
  }
  writeSecretFile(filePath, `${JSON.stringify(stored, null, 2)}\n`)
}

export function loadOrCreateRelayConfig(
  dataDir: string,
  opts?: { cipher?: RelaySecretCipher; preferredPort?: number },
): PersistedRelayConfig {
  const filePath = path.join(dataDir, RELAY_CONFIG_FILENAME)
  const desiredPort = isValidPort(opts?.preferredPort) ? opts.preferredPort : DEFAULT_RELAY_PORT

  if (fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StoredRelayConfigFile
      let token: string | null = null
      if (typeof raw.encryptedToken === 'string' && raw.encryptedToken.length > 0 && opts?.cipher) {
        try {
          const decrypted = opts.cipher.decrypt(raw.encryptedToken).trim()
          if (decrypted.length > 0) token = decrypted
        } catch {
          token = null
        }
      } else if (typeof raw.pairingToken === 'string' && raw.pairingToken.trim().length > 0) {
        token = raw.pairingToken.trim()
      }

      if (token) {
        const now = new Date().toISOString()
        const resolvedPort = isValidPort(opts?.preferredPort)
          ? opts.preferredPort
          : isValidPort(raw.preferredPort)
            ? raw.preferredPort
            : DEFAULT_RELAY_PORT
        const loaded: PersistedRelayConfig = {
          pairingToken: token,
          preferredPort: resolvedPort,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
        }
        // Upgrade plaintext storage to encrypted when a cipher is newly supplied.
        if (opts?.cipher && !raw.encryptedToken) {
          loaded.updatedAt = now
          saveRelayConfig(dataDir, loaded, { cipher: opts.cipher })
        }
        return loaded
      }
    } catch {
      // Corrupt config file; regenerate cleanly below.
    }
  }

  const now = new Date().toISOString()
  const created: PersistedRelayConfig = {
    pairingToken: generatePairingToken(),
    preferredPort: desiredPort,
    createdAt: now,
    updatedAt: now,
  }
  saveRelayConfig(dataDir, created, { cipher: opts?.cipher })
  return created
}

export function rotateRelayToken(
  dataDir: string,
  opts?: { cipher?: RelaySecretCipher; preferredPort?: number },
): PersistedRelayConfig {
  const existing = loadOrCreateRelayConfig(dataDir, opts)
  const now = new Date().toISOString()
  const rotated: PersistedRelayConfig = {
    pairingToken: generatePairingToken(),
    preferredPort: isValidPort(opts?.preferredPort) ? opts.preferredPort : existing.preferredPort,
    createdAt: existing.createdAt,
    updatedAt: now,
  }
  saveRelayConfig(dataDir, rotated, { cipher: opts?.cipher })
  return rotated
}

export function writeActiveRelayMetadata(
  dataDir: string,
  port: number,
  pid: number = process.pid,
): RelayActiveMetadata {
  const meta: RelayActiveMetadata = {
    port,
    pid,
    updatedAt: new Date().toISOString(),
  }
  const filePath = path.join(dataDir, RELAY_ACTIVE_FILENAME)
  writeSecretFile(filePath, `${JSON.stringify(meta, null, 2)}\n`)
  return meta
}

export function readActiveRelayMetadata(dataDir: string): RelayActiveMetadata | null {
  const filePath = path.join(dataDir, RELAY_ACTIVE_FILENAME)
  if (!fs.existsSync(filePath)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<RelayActiveMetadata>
    if (
      !isValidPort(raw.port) ||
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.updatedAt !== 'string'
    ) {
      return null
    }
    return { port: raw.port, pid: raw.pid, updatedAt: raw.updatedAt }
  } catch {
    return null
  }
}

export function removeActiveRelayMetadata(dataDir: string, expectedPid?: number): void {
  const filePath = path.join(dataDir, RELAY_ACTIVE_FILENAME)
  if (!fs.existsSync(filePath)) return
  if (expectedPid !== undefined) {
    const current = readActiveRelayMetadata(dataDir)
    if (current && current.pid !== expectedPid) return
  }
  try {
    fs.unlinkSync(filePath)
  } catch {
    // Ignore ENOENT races during shutdown.
  }
}

export function buildPairingUri(port: number, token: string): string {
  return `${PAIRING_URI_SCHEME}://relay?port=${port}&token=${encodeURIComponent(token)}`
}

export function parsePairingUri(raw: string): ParsedPairingCredentials | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  // 1. JSON payload: {"port": 17832, "token": "..."} or {"relayPort": ..., "pairingToken": ...}
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const port = Number(parsed.port ?? parsed.relayPort)
      const token = String(parsed.token ?? parsed.pairingToken ?? '').trim()
      if (isValidPort(port) && token.length > 0) {
        return { port, token }
      }
      return null
    } catch {
      return null
    }
  }

  // 2. URI format: cubeplex-pair://relay?port=17832&token=...
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed)
      if (url.protocol !== `${PAIRING_URI_SCHEME}:`) return null
      const port = Number(url.searchParams.get('port'))
      const token = (url.searchParams.get('token') ?? '').trim()
      if (isValidPort(port) && token.length > 0) {
        return { port, token }
      }
      return null
    } catch {
      return null
    }
  }

  // 3. Query string: port=17832&token=...
  if (trimmed.includes('port=') && trimmed.includes('token=')) {
    const params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed)
    const port = Number(params.get('port'))
    const token = (params.get('token') ?? '').trim()
    if (isValidPort(port) && token.length > 0) {
      return { port, token }
    }
  }

  return null
}

function normalizeExtensionOrigin(idOrOrigin: string): string {
  const trimmed = idOrOrigin.trim()
  if (trimmed.startsWith('chrome-extension://')) {
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
  }
  return `chrome-extension://${trimmed.replace(/^\/+|\/+$/g, '')}/`
}

export class NativeMessagingHelper {
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private readonly env: NodeJS.ProcessEnv

  constructor(opts?: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv }) {
    this.platform = opts?.platform ?? process.platform
    this.homeDir = opts?.homeDir ?? os.homedir()
    this.env = opts?.env ?? process.env
  }

  getNativeMessagingDirs(): Record<SupportedBrowserTarget, string> {
    if (this.platform === 'darwin') {
      const appSupport = path.join(this.homeDir, 'Library', 'Application Support')
      return {
        chrome: path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts'),
        edge: path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts'),
        arc: path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts'),
        brave: path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
        chromium: path.join(appSupport, 'Chromium', 'NativeMessagingHosts'),
      }
    }

    if (this.platform === 'win32') {
      const localAppData = this.env.LOCALAPPDATA || path.join(this.homeDir, 'AppData', 'Local')
      const base = path.join(localAppData, 'CubePlex', 'NativeMessagingHosts')
      return {
        chrome: path.join(base, 'chrome'),
        edge: path.join(base, 'edge'),
        arc: path.join(base, 'arc'),
        brave: path.join(base, 'brave'),
        chromium: path.join(base, 'chromium'),
      }
    }

    const configHome = this.env.XDG_CONFIG_HOME || path.join(this.homeDir, '.config')
    return {
      chrome: path.join(configHome, 'google-chrome', 'NativeMessagingHosts'),
      edge: path.join(configHome, 'microsoft-edge', 'NativeMessagingHosts'),
      arc: path.join(configHome, 'arc', 'NativeMessagingHosts'),
      brave: path.join(configHome, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      chromium: path.join(configHome, 'chromium', 'NativeMessagingHosts'),
    }
  }

  buildManifest(opts: {
    hostBinaryPath: string
    allowedExtensionIds: string[]
    hostName?: string
    description?: string
  }): NativeMessagingManifest {
    const allowedOrigins = opts.allowedExtensionIds
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .map(normalizeExtensionOrigin)

    return {
      name: opts.hostName ?? NATIVE_MESSAGING_HOST_NAME,
      description: opts.description ?? 'CubePlex Desktop Browser Relay Native Messaging Host',
      path: opts.hostBinaryPath,
      type: 'stdio',
      allowed_origins: allowedOrigins,
    }
  }

  installManifests(opts: {
    hostBinaryPath: string
    allowedExtensionIds: string[]
    browsers?: SupportedBrowserTarget[]
    hostName?: string
    description?: string
    onlyExistingBrowserDirs?: boolean
  }): NativeMessagingInstallResult {
    const hostName = opts.hostName ?? NATIVE_MESSAGING_HOST_NAME
    const manifest = this.buildManifest({
      hostBinaryPath: opts.hostBinaryPath,
      allowedExtensionIds: opts.allowedExtensionIds,
      hostName,
      description: opts.description,
    })
    const dirs = this.getNativeMessagingDirs()
    const targets: SupportedBrowserTarget[] = opts.browsers ?? ['chrome', 'edge', 'arc']
    const onlyExisting = opts.onlyExistingBrowserDirs ?? true

    const installed: NativeMessagingInstallResult['installed'] = []
    const skipped: NativeMessagingInstallResult['skipped'] = []

    for (const browser of targets) {
      const targetDir = dirs[browser]
      const browserProfileDir = path.dirname(targetDir)

      if (onlyExisting && !fs.existsSync(browserProfileDir)) {
        skipped.push({
          browser,
          reason: `Browser profile directory not found: ${browserProfileDir}`,
        })
        continue
      }

      fs.mkdirSync(targetDir, { recursive: true })
      const manifestPath = path.join(targetDir, `${hostName}.json`)
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8')
      installed.push({ browser, manifestPath })
    }

    return { installed, skipped }
  }

  uninstallManifests(opts?: { browsers?: SupportedBrowserTarget[]; hostName?: string }): string[] {
    const hostName = opts?.hostName ?? NATIVE_MESSAGING_HOST_NAME
    const dirs = this.getNativeMessagingDirs()
    const targets: SupportedBrowserTarget[] = opts?.browsers ?? [
      'chrome',
      'edge',
      'arc',
      'brave',
      'chromium',
    ]
    const removed: string[] = []

    for (const browser of targets) {
      const manifestPath = path.join(dirs[browser], `${hostName}.json`)
      if (fs.existsSync(manifestPath)) {
        try {
          fs.unlinkSync(manifestPath)
          removed.push(manifestPath)
        } catch {
          // Ignore permission/race errors during cleanup.
        }
      }
    }
    return removed
  }
}
