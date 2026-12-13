import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AuthState, DesktopPlatform, ServerProfile } from '../shared/types'

export interface StoredTokenRecord {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  deviceId: string
  sessionId: string
}

export interface TokenCipher {
  isAvailable?: () => boolean
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string
}

export interface PkcePair {
  verifier: string
  challenge: string
  state: string
}

export function generatePkcePair(): PkcePair {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const state = crypto.randomBytes(24).toString('base64url')
  return { verifier, challenge, state }
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8')
  const bufB = Buffer.from(b, 'utf-8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  return /^(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$/i.test(hostHeader.trim())
}

interface PendingAuthFlow {
  profileId: string
  baseUrl: string
  verifier: string
  state: string
  redirectUri: string
  server: http.Server | null
  timer: ReturnType<typeof setTimeout>
}

interface DesktopAuthManagerOptions {
  dataDir: string
  appVersion: string
  platform: DesktopPlatform
  cipher: TokenCipher | null
  getProfile: (profileId: string) => ServerProfile | undefined
  getActiveProfileId: () => string
  openExternalUrl: (url: string) => Promise<void>
  fetchImpl?: typeof fetch
  deviceName?: string
}

const REFRESH_SKEW_MS = 30_000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000

export class DesktopAuthManager {
  private readonly filePath: string
  private readonly appVersion: string
  private readonly platform: DesktopPlatform
  private readonly cipher: TokenCipher | null
  private readonly getProfile: (profileId: string) => ServerProfile | undefined
  private readonly getActiveProfileId: () => string
  private readonly openExternalUrl: (url: string) => Promise<void>
  private readonly fetchImpl: typeof fetch
  private readonly deviceName: string

  private tokensByProfile: Record<string, StoredTokenRecord> = {}
  private lastErrorByProfile: Record<string, string | null> = {}
  private authGenerationByProfile = new Map<string, number>()
  private inFlightRefreshByProfile = new Map<string, Promise<boolean>>()
  private pendingFlow: PendingAuthFlow | null = null
  private loginFlowGen = 0
  private disposed = false
  private listeners = new Set<(state: AuthState) => void>()

  constructor(opts: DesktopAuthManagerOptions) {
    this.filePath = path.join(opts.dataDir, 'auth-tokens.json')
    this.appVersion = opts.appVersion
    this.platform = opts.platform
    this.cipher = opts.cipher
    this.getProfile = opts.getProfile
    this.getActiveProfileId = opts.getActiveProfileId
    this.openExternalUrl = opts.openExternalUrl
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.deviceName = opts.deviceName ?? (os.hostname() || 'CubePlex Desktop')
    this.tokensByProfile = this.loadTokens()
  }

  private isCipherAvailable(): boolean {
    if (!this.cipher) return false
    return this.cipher.isAvailable ? this.cipher.isAvailable() : true
  }

  private bumpAuthGeneration(profileId: string): number {
    const next = (this.authGenerationByProfile.get(profileId) ?? 0) + 1
    this.authGenerationByProfile.set(profileId, next)
    this.inFlightRefreshByProfile.delete(profileId)
    return next
  }

  private getAuthGeneration(profileId: string): number {
    return this.authGenerationByProfile.get(profileId) ?? 0
  }

  private loadTokens(): Record<string, StoredTokenRecord> {
    if (!this.isCipherAvailable() || !this.cipher) {
      return {}
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      const encryptedMap = JSON.parse(raw) as Record<string, string>
      const out: Record<string, StoredTokenRecord> = {}
      for (const [profileId, blob] of Object.entries(encryptedMap)) {
        try {
          const decoded = JSON.parse(this.cipher.decrypt(blob)) as StoredTokenRecord
          if (decoded.accessToken && decoded.refreshToken && decoded.deviceId) {
            out[profileId] = decoded
          }
        } catch {
          // Skip undecryptable entry (e.g. Keychain reset or legacy format).
        }
      }
      return out
    } catch {
      return {}
    }
  }

  private saveTokens(): void {
    // Refuse plaintext disk persistence when OS safeStorage is unavailable.
    if (!this.isCipherAvailable() || !this.cipher) {
      return
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const encryptedMap: Record<string, string> = {}
    for (const [profileId, rec] of Object.entries(this.tokensByProfile)) {
      encryptedMap[profileId] = this.cipher.encrypt(JSON.stringify(rec))
    }
    fs.writeFileSync(this.filePath, JSON.stringify(encryptedMap, null, 2), { mode: 0o600 })
  }

  private emitState(profileId: string, error?: string | null): void {
    this.lastErrorByProfile[profileId] = error ?? null
    if (profileId !== this.getActiveProfileId()) return
    const state = this.getState(profileId, error)
    for (const cb of this.listeners) {
      cb(state)
    }
  }

  onAuthChanged(cb: (state: AuthState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  getState(profileId = this.getActiveProfileId(), error?: string | null): AuthState {
    const rec = this.tokensByProfile[profileId]
    const resolvedError = error !== undefined ? error : (this.lastErrorByProfile[profileId] ?? null)
    return {
      authenticated: Boolean(rec?.accessToken && rec?.refreshToken),
      profileId,
      deviceId: rec?.deviceId ?? null,
      sessionId: rec?.sessionId ?? null,
      error: resolvedError,
    }
  }

  setTokenRecordForTesting(profileId: string, record: StoredTokenRecord): void {
    this.bumpAuthGeneration(profileId)
    this.lastErrorByProfile[profileId] = null
    this.tokensByProfile[profileId] = record
    this.saveTokens()
  }

  clearProfile(profileId: string): void {
    this.bumpAuthGeneration(profileId)
    if (this.pendingFlow?.profileId === profileId) {
      this.clearPendingFlow()
    }
    delete this.tokensByProfile[profileId]
    delete this.lastErrorByProfile[profileId]
    this.saveTokens()
  }

  private clearPendingFlow(): void {
    if (!this.pendingFlow) return
    clearTimeout(this.pendingFlow.timer)
    try {
      this.pendingFlow.server?.closeAllConnections?.()
      this.pendingFlow.server?.close()
    } catch {
      // ignore close errors
    }
    this.pendingFlow = null
  }

  async startLogin(profileId: string): Promise<void> {
    const profile = this.getProfile(profileId)
    if (!profile) {
      throw new Error(`Unknown server profile: ${profileId}`)
    }
    this.lastErrorByProfile[profileId] = null
    this.clearPendingFlow()
    const myGen = ++this.loginFlowGen

    const pkce = generatePkcePair()
    const { server, redirectUri } = await this.startLoopbackCallbackServer()

    if (this.disposed || myGen !== this.loginFlowGen) {
      server.closeAllConnections?.()
      server.close()
      return
    }

    const timer = setTimeout(() => {
      this.clearPendingFlow()
      this.emitState(profileId, 'Sign-in timed out. Please try again.')
    }, LOGIN_TIMEOUT_MS)

    this.pendingFlow = {
      profileId,
      baseUrl: profile.baseUrl,
      verifier: pkce.verifier,
      state: pkce.state,
      redirectUri,
      server,
      timer,
    }

    const params = new URLSearchParams({
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      state: pkce.state,
    })
    const authorizeUrl = `${profile.baseUrl}/auth/desktop/authorize?${params.toString()}`
    try {
      await this.openExternalUrl(authorizeUrl)
    } catch (err) {
      if (this.pendingFlow?.state === pkce.state) {
        this.clearPendingFlow()
      }
      throw err
    }
  }

  private startLoopbackCallbackServer(): Promise<{ server: http.Server; redirectUri: string }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        res.setHeader('Connection', 'close')
        if (req.method !== 'GET' || !isLoopbackHostHeader(req.headers.host)) {
          res.writeHead(400)
          res.end('Bad request')
          return
        }
        let reqUrl: URL
        try {
          reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        } catch {
          res.writeHead(400)
          res.end('Bad request')
          return
        }
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const code = reqUrl.searchParams.get('code') ?? ''
        const state = reqUrl.searchParams.get('state') ?? ''
        const flow = this.pendingFlow
        if (!flow || !code || !state || !timingSafeEqualString(state, flow.state)) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Invalid or expired sign-in callback.')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(
          '<!doctype html><html><body style="font-family:system-ui;padding:32px;text-align:center">' +
            '<h2>CubePlex Desktop</h2><p>Authentication received. You can close this tab.</p>' +
            '</body></html>',
        )
        void this.handleCallbackParams(code, state)
      })
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Failed to bind loopback callback server'))
          return
        }
        resolve({
          server,
          redirectUri: `http://127.0.0.1:${addr.port}/callback`,
        })
      })
    })
  }

  async handleDeepLinkCallback(rawUrl: string): Promise<void> {
    try {
      const parsed = new URL(rawUrl)
      if (
        parsed.protocol !== 'cubeplex:' ||
        parsed.host !== 'auth' ||
        parsed.pathname !== '/callback'
      ) {
        return
      }
      const code = parsed.searchParams.get('code') ?? ''
      const state = parsed.searchParams.get('state') ?? ''
      await this.handleCallbackParams(code, state)
    } catch {
      // Ignore malformed deep links.
    }
  }

  private async handleCallbackParams(code: string, state: string): Promise<void> {
    const flow = this.pendingFlow
    if (!flow) return
    // Ignore mismatched/forged callbacks without cancelling the active login flow.
    if (!code || !state || !timingSafeEqualString(state, flow.state)) {
      return
    }
    this.clearPendingFlow()

    const startGen = this.getAuthGeneration(flow.profileId)
    const existingDeviceId = this.tokensByProfile[flow.profileId]?.deviceId ?? null
    try {
      const res = await this.fetchImpl(`${flow.baseUrl}/api/v1/auth/desktop/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          code_verifier: flow.verifier,
          redirect_uri: flow.redirectUri,
          device_name: this.deviceName,
          platform: this.platform,
          arch: process.arch,
          app_version: this.appVersion,
          ...(existingDeviceId ? { device_id: existingDeviceId } : {}),
        }),
      })
      if (!res.ok) {
        throw new Error(`Token exchange failed (HTTP ${res.status})`)
      }
      const data = (await res.json()) as {
        access_token: string
        refresh_token: string
        expires_in: number
        device_id: string
        session_id: string
      }
      // If logout, profile removal, or app disposal happened while token exchange
      // was in flight, discard the token and best-effort revoke it remotely.
      if (
        this.disposed ||
        this.getAuthGeneration(flow.profileId) !== startGen ||
        !this.getProfile(flow.profileId)
      ) {
        try {
          await this.fetchImpl(`${flow.baseUrl}/api/v1/auth/desktop/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${data.access_token}` },
          })
        } catch {
          // Best-effort remote revoke.
        }
        return
      }
      this.bumpAuthGeneration(flow.profileId)
      this.tokensByProfile[flow.profileId] = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAtMs: Date.now() + data.expires_in * 1000,
        deviceId: data.device_id,
        sessionId: data.session_id,
      }
      this.saveTokens()
      this.emitState(flow.profileId, null)
    } catch (err) {
      if (
        this.disposed ||
        this.getAuthGeneration(flow.profileId) !== startGen ||
        !this.getProfile(flow.profileId)
      ) {
        return
      }
      this.emitState(
        flow.profileId,
        err instanceof Error ? err.message : 'Failed to complete desktop sign-in',
      )
    }
  }

  async getAccessToken(profileId = this.getActiveProfileId()): Promise<string | null> {
    const rec = this.tokensByProfile[profileId]
    if (!rec) return null
    if (Date.now() + REFRESH_SKEW_MS >= rec.expiresAtMs) {
      const ok = await this.refreshAccessToken(profileId)
      if (!ok) return null
      return this.tokensByProfile[profileId]?.accessToken ?? null
    }
    return rec.accessToken
  }

  refreshAccessToken(profileId = this.getActiveProfileId()): Promise<boolean> {
    const existing = this.inFlightRefreshByProfile.get(profileId)
    if (existing) return existing

    const run = this.executeRefresh(profileId).finally(() => {
      if (this.inFlightRefreshByProfile.get(profileId) === run) {
        this.inFlightRefreshByProfile.delete(profileId)
      }
    })
    this.inFlightRefreshByProfile.set(profileId, run)
    return run
  }

  private async executeRefresh(profileId: string): Promise<boolean> {
    const rec = this.tokensByProfile[profileId]
    const profile = this.getProfile(profileId)
    if (!rec || !profile) return false
    const startGen = this.getAuthGeneration(profileId)

    try {
      const res = await this.fetchImpl(`${profile.baseUrl}/api/v1/auth/desktop/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: rec.refreshToken }),
      })
      // If logout or a new sign-in happened while refresh was in flight, do not
      // mutate or resurrect the session.
      if (this.getAuthGeneration(profileId) !== startGen) {
        return false
      }
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          this.bumpAuthGeneration(profileId)
          delete this.tokensByProfile[profileId]
          this.saveTokens()
          this.emitState(profileId, 'Session expired. Please sign in again.')
        }
        return false
      }
      const data = (await res.json()) as {
        access_token: string
        refresh_token: string
        expires_in: number
        device_id: string
        session_id: string
      }
      if (this.getAuthGeneration(profileId) !== startGen) {
        return false
      }
      this.tokensByProfile[profileId] = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAtMs: Date.now() + data.expires_in * 1000,
        deviceId: data.device_id,
        sessionId: data.session_id,
      }
      this.saveTokens()
      this.emitState(profileId, null)
      return true
    } catch {
      return false
    }
  }

  async logout(profileId = this.getActiveProfileId()): Promise<void> {
    this.bumpAuthGeneration(profileId)
    const rec = this.tokensByProfile[profileId]
    const profile = this.getProfile(profileId)
    delete this.tokensByProfile[profileId]
    this.saveTokens()
    this.emitState(profileId, null)

    if (rec && profile) {
      try {
        await this.fetchImpl(`${profile.baseUrl}/api/v1/auth/desktop/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rec.accessToken}` },
        })
      } catch {
        // Best-effort remote revoke; local tokens are already cleared.
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.loginFlowGen += 1
    this.clearPendingFlow()
  }
}
