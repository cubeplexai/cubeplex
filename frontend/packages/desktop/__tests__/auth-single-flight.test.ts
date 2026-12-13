import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopAuthManager, generatePkcePair, type TokenCipher } from '../electron/main/auth'
import {
  DEFAULT_CLOUD_PROFILE_ID,
  normalizeServerUrl,
  ProfileStore,
} from '../electron/main/profiles'

const testCipher: TokenCipher = {
  encrypt: (plain) => `test:${Buffer.from(plain, 'utf-8').toString('base64')}`,
  decrypt: (cipher) => Buffer.from(cipher.slice(5), 'base64').toString('utf-8'),
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-desktop-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

describe('DesktopAuthManager & ProfileStore', () => {
  it('generates RFC 7636 S256 PKCE pairs accurately', () => {
    const pair = generatePkcePair()
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43)
    const expected = crypto.createHash('sha256').update(pair.verifier).digest('base64url')
    expect(pair.challenge).toBe(expected)
    expect(pair.state.length).toBeGreaterThanOrEqual(24)
  })

  it('validates and normalizes server URLs and probes /api/v1/system/info', async () => {
    expect(normalizeServerUrl('https://cloud.cubeplex.ai///')).toBe('https://cloud.cubeplex.ai')
    expect(normalizeServerUrl('http://localhost:8000/')).toBe('http://localhost:8000')
    expect(() => normalizeServerUrl('http://insecure.example.com')).toThrow()
    expect(() => normalizeServerUrl('https://user:pass@example.com')).toThrow()

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ desktop_bridge_enabled: true, min_desktop_version: '0.1.0' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    const dir = makeTempDir()
    const store = new ProfileStore(dir, fetchMock)
    const added = await store.add('https://selfhosted.acme.internal/', 'Acme')
    expect(added.baseUrl).toBe('https://selfhosted.acme.internal')
    expect(added.desktopBridgeEnabled).toBe(true)
    expect(store.getActive().id).toBe(added.id)
    expect(() => store.remove(DEFAULT_CLOUD_PROFILE_ID)).toThrow()
  })

  it('coalesces concurrent refreshAccessToken calls into exactly one HTTP refresh', async () => {
    const dir = makeTempDir()
    const profiles = new ProfileStore(dir)

    let resolveFetch!: (res: Response) => void
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const auth = new DesktopAuthManager({
      dataDir: dir,
      appVersion: '0.11.0',
      platform: 'macos',
      cipher: testCipher,
      getProfile: (id) => profiles.getById(id),
      getActiveProfileId: () => profiles.list().activeProfileId,
      openExternalUrl: async () => {},
      fetchImpl: fetchMock,
    })

    auth.setTokenRecordForTesting(DEFAULT_CLOUD_PROFILE_ID, {
      accessToken: 'expired-jwt',
      refreshToken: 'rt-1',
      expiresAtMs: Date.now() - 10_000,
      deviceId: 'ddev-12345678901234',
      sessionId: 'dsess-12345678901234',
    })

    // Fire 10 concurrent refreshes.
    const pending = Array.from({ length: 10 }, () => auth.refreshAccessToken())
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    resolveFetch(
      new Response(
        JSON.stringify({
          access_token: 'fresh-jwt',
          refresh_token: 'rt-2',
          expires_in: 900,
          device_id: 'ddev-12345678901234',
          session_id: 'dsess-12345678901234',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const results = await Promise.all(pending)
    expect(results.every((ok) => ok === true)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await auth.getAccessToken()).toBe('fresh-jwt')
  })

  it('clears stored tokens and emits unauthenticated when refresh rotation fails', async () => {
    const dir = makeTempDir()
    const profiles = new ProfileStore(dir)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ detail: 'Reused' }), { status: 401 }))

    const auth = new DesktopAuthManager({
      dataDir: dir,
      appVersion: '0.11.0',
      platform: 'macos',
      cipher: testCipher,
      getProfile: (id) => profiles.getById(id),
      getActiveProfileId: () => profiles.list().activeProfileId,
      openExternalUrl: async () => {},
      fetchImpl: fetchMock,
    })

    auth.setTokenRecordForTesting(DEFAULT_CLOUD_PROFILE_ID, {
      accessToken: 'old-jwt',
      refreshToken: 'rt-reused',
      expiresAtMs: Date.now() - 10_000,
      deviceId: 'ddev-12345678901234',
      sessionId: 'dsess-12345678901234',
    })

    const states: Array<{ authenticated: boolean; error?: string | null }> = []
    auth.onAuthChanged((s) => states.push(s))

    const ok = await auth.refreshAccessToken()
    expect(ok).toBe(false)
    expect(auth.getState().authenticated).toBe(false)
    expect(await auth.getAccessToken()).toBeNull()
    expect(states[states.length - 1]?.authenticated).toBe(false)
  })

  it('preserves tokens on transient 503 refresh errors and does not resurrect after logout', async () => {
    const dir = makeTempDir()
    const profiles = new ProfileStore(dir)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }))

    const auth = new DesktopAuthManager({
      dataDir: dir,
      appVersion: '0.11.0',
      platform: 'macos',
      cipher: testCipher,
      getProfile: (id) => profiles.getById(id),
      getActiveProfileId: () => profiles.list().activeProfileId,
      openExternalUrl: async () => {},
      fetchImpl: fetchMock,
    })

    auth.setTokenRecordForTesting(DEFAULT_CLOUD_PROFILE_ID, {
      accessToken: 'tok-1',
      refreshToken: 'rt-1',
      expiresAtMs: Date.now() + 60_000,
      deviceId: 'ddev-12345678901234',
      sessionId: 'dsess-12345678901234',
    })

    // Transient 503 returns false without wiping stored tokens.
    expect(await auth.refreshAccessToken()).toBe(false)
    expect(auth.getState().authenticated).toBe(true)

    // Logout while a refresh is in flight must not resurrect the session.
    let resolveRefresh!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    const refreshPromise = auth.refreshAccessToken()
    await auth.logout(DEFAULT_CLOUD_PROFILE_ID)
    resolveRefresh(
      new Response(
        JSON.stringify({
          access_token: 'zombie-jwt',
          refresh_token: 'rt-zombie',
          expires_in: 900,
          device_id: 'ddev-12345678901234',
          session_id: 'dsess-12345678901234',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    expect(await refreshPromise).toBe(false)
    expect(auth.getState().authenticated).toBe(false)
  })

  it('refuses plaintext disk persistence when safeStorage cipher is unavailable', () => {
    const dir = makeTempDir()
    const profiles = new ProfileStore(dir)
    const unavailableCipher: TokenCipher = {
      isAvailable: () => false,
      encrypt: () => {
        throw new Error('should not encrypt')
      },
      decrypt: () => {
        throw new Error('should not decrypt')
      },
    }
    const auth = new DesktopAuthManager({
      dataDir: dir,
      appVersion: '0.11.0',
      platform: 'macos',
      cipher: unavailableCipher,
      getProfile: (id) => profiles.getById(id),
      getActiveProfileId: () => profiles.list().activeProfileId,
      openExternalUrl: async () => {},
    })
    auth.setTokenRecordForTesting(DEFAULT_CLOUD_PROFILE_ID, {
      accessToken: 'mem-only',
      refreshToken: 'rt-mem',
      expiresAtMs: Date.now() + 60_000,
      deviceId: 'ddev-12345678901234',
      sessionId: 'dsess-12345678901234',
    })
    expect(auth.getState().authenticated).toBe(true)
    expect(fs.existsSync(path.join(dir, 'auth-tokens.json'))).toBe(false)
  })

  it('ignores deep-link callbacks with wrong pathname or mismatched state without aborting login', async () => {
    const dir = makeTempDir()
    const profiles = new ProfileStore(dir)
    let openedUrl = ''
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'tok-ok',
          refresh_token: 'rt-ok',
          expires_in: 900,
          device_id: 'ddev-12345678901234',
          session_id: 'dsess-12345678901234',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const auth = new DesktopAuthManager({
      dataDir: dir,
      appVersion: '0.11.0',
      platform: 'macos',
      cipher: testCipher,
      getProfile: (id) => profiles.getById(id),
      getActiveProfileId: () => profiles.list().activeProfileId,
      openExternalUrl: async (url) => {
        openedUrl = url
      },
      fetchImpl: fetchMock,
    })

    await auth.startLogin(DEFAULT_CLOUD_PROFILE_ID)
    const realState = new URL(openedUrl).searchParams.get('state')
    expect(realState).toBeTruthy()

    // Forged pathname and mismatched state must be ignored without clearing pendingFlow.
    await auth.handleDeepLinkCallback(`cubeplex://auth/other?code=abc&state=${realState}`)
    await auth.handleDeepLinkCallback('cubeplex://auth/callback?code=abc&state=wrong-state')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(auth.getState().authenticated).toBe(false)
    expect(auth.getState().error).toBeNull()

    // Real callback still succeeds.
    await auth.handleDeepLinkCallback(`cubeplex://auth/callback?code=real-code&state=${realState}`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(auth.getState().authenticated).toBe(true)
    auth.dispose()
  })
})
