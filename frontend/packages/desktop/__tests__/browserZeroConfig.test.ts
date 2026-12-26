import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserAdapter, type BrowserPairingRequest } from '../electron/bridge/browserAdapter'
import { syncBundledExtensionDir } from '../electron/bridge/extensionBundle'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import {
  DEFAULT_RELAY_PORT,
  RELAY_ACTIVE_FILENAME,
  RELAY_CONFIG_FILENAME,
  buildCandidatePorts,
  buildPairingUri,
  loadOrCreateRelayConfig,
  parsePairingUri,
  readActiveRelayMetadata,
  type RelaySecretCipher,
} from '../electron/bridge/relayDiscovery'

const tempDirs: string[] = []
const activeAdapters: BrowserAdapter[] = []
const activeServers: net.Server[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-relay-test-'))
  tempDirs.push(dir)
  return dir
}

function occupyPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      activeServers.push(server)
      resolve(server)
    })
  })
}

afterEach(async () => {
  for (const adapter of activeAdapters.splice(0)) {
    await adapter.close()
  }
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('relayDiscovery & zero-config BrowserAdapter', () => {
  it('persists pairing secret with 0o600 permissions and reuses it across restarts', async () => {
    const dataDir = makeTempDir()
    const policy = new PolicyEngine()

    const first = new BrowserAdapter(policy, { dataDir, preferredPort: 0 })
    activeAdapters.push(first)
    const firstPort = await first.startRelay()
    const firstSnap = first.getSnapshot()

    const configPath = path.join(dataDir, RELAY_CONFIG_FILENAME)
    expect(fs.existsSync(configPath)).toBe(true)
    if (process.platform !== 'win32') {
      const mode = fs.statSync(configPath).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Active discovery metadata is written on bind.
    const activeMeta = readActiveRelayMetadata(dataDir)
    expect(activeMeta).not.toBeNull()
    expect(activeMeta?.port).toBe(firstPort)
    expect(activeMeta?.pid).toBe(process.pid)
    expect(firstSnap.pairingUri).toBe(buildPairingUri(firstPort, firstSnap.pairingToken))

    // Active discovery metadata is cleaned up on close.
    await first.close()
    expect(fs.existsSync(path.join(dataDir, RELAY_ACTIVE_FILENAME))).toBe(false)

    // Second instance in the same dataDir loads the exact same pairing token.
    const second = new BrowserAdapter(policy, { dataDir, preferredPort: 0 })
    activeAdapters.push(second)
    const secondPort = await second.startRelay()
    expect(second.getSnapshot().pairingToken).toBe(firstSnap.pairingToken)

    // Existing token authenticates against the restarted relay.
    const ws = new WebSocket(
      `ws://127.0.0.1:${secondPort}/relay?token=${encodeURIComponent(firstSnap.pairingToken)}`,
      { headers: { Origin: 'chrome-extension://abcdefghijklmnop' } },
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    expect(second.isConnected()).toBe(true)
    ws.close()
  })

  it('supports optional cipher encryption', () => {
    const dataDir = makeTempDir()
    const cipher: RelaySecretCipher = {
      encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf-8').toString('base64'),
      decrypt: (ct) => {
        const decoded = Buffer.from(ct, 'base64').toString('utf-8')
        if (!decoded.startsWith('enc:')) throw new Error('Invalid ciphertext')
        return decoded.slice(4)
      },
    }

    const created = loadOrCreateRelayConfig(dataDir, { cipher })
    const rawDisk = fs.readFileSync(path.join(dataDir, RELAY_CONFIG_FILENAME), 'utf-8')
    expect(rawDisk).not.toContain(created.pairingToken)
    expect(rawDisk).toContain('encryptedToken')

    const reloaded = loadOrCreateRelayConfig(dataDir, { cipher })
    expect(reloaded.pairingToken).toBe(created.pairingToken)
  })

  it('binds deterministic preferred port and falls back to next port when busy', async () => {
    // Find an unused high base port for an isolated deterministic fallback test.
    const probeServer = await occupyPort(0)
    const basePort = (probeServer.address() as net.AddressInfo).port
    const fallbackPort = basePort + 1

    const dataDir = makeTempDir()
    const policy = new PolicyEngine()
    const adapter = new BrowserAdapter(policy, {
      dataDir,
      preferredPort: basePort,
      fallbackPorts: [fallbackPort],
    })
    activeAdapters.push(adapter)

    const boundPort = await adapter.startRelay()
    // basePort is occupied by probeServer, so it must fall back (to fallbackPort or ephemeral if busy).
    expect(boundPort).not.toBe(basePort)
    expect(boundPort).toBeGreaterThan(0)
    expect(readActiveRelayMetadata(dataDir)?.port).toBe(boundPort)

    // Verify default candidate port ordering starts at 17832, includes 17833..17842, ends with 0.
    const defaults = buildCandidatePorts()
    expect(defaults[0]).toBe(DEFAULT_RELAY_PORT)
    expect(defaults.slice(1, 11)).toEqual([
      17833, 17834, 17835, 17836, 17837, 17838, 17839, 17840, 17841, 17842,
    ])
    expect(defaults[defaults.length - 1]).toBe(0)
  })

  it('builds and parses pairing URIs, JSON payloads, and query strings', () => {
    const uri = buildPairingUri(17832, 'tok_abc+123/xyz=')
    expect(uri.startsWith('cubeplex-pair://relay?')).toBe(true)
    expect(parsePairingUri(uri)).toEqual({ port: 17832, token: 'tok_abc+123/xyz=' })

    expect(parsePairingUri(JSON.stringify({ port: 17833, token: 'secret-1' }))).toEqual({
      port: 17833,
      token: 'secret-1',
    })
    expect(parsePairingUri(JSON.stringify({ relayPort: 17834, pairingToken: 'secret-2' }))).toEqual(
      {
        port: 17834,
        token: 'secret-2',
      },
    )
    expect(parsePairingUri('port=17835&token=secret-3')).toEqual({
      port: 17835,
      token: 'secret-3',
    })

    expect(parsePairingUri('https://evil.example/?port=17832&token=abc')).toBeNull()
    expect(parsePairingUri('cubeplex-pair://relay?port=99999&token=abc')).toBeNull()
    expect(parsePairingUri('not-a-pairing-payload')).toBeNull()
  })

  it('stages agent-desktop binary from local source and gracefully skips offline when --skip-if-missing is set', async () => {
    const scriptUrl = pathToFileURL(
      path.resolve(__dirname, '../scripts/fetch-agent-desktop.mjs'),
    ).href
    const mod = (await import(scriptUrl)) as {
      buildDownloadUrl: (args: {
        repo: string
        version: string
        platform: string
        arch: string
        url: string
      }) => string
      stageAgentDesktop: (args: Record<string, unknown>) => Promise<{
        status: string
        destPath: string
      }>
    }

    expect(
      mod.buildDownloadUrl({
        repo: 'vercel-labs/agent-desktop',
        version: '1.4.1',
        platform: 'darwin',
        arch: 'arm64',
        url: '',
      }),
    ).toBe(
      'https://github.com/vercel-labs/agent-desktop/releases/download/v1.4.1/agent-desktop-v1.4.1-aarch64-apple-darwin.tar.gz',
    )

    expect(
      mod.buildDownloadUrl({
        repo: 'vercel-labs/agent-desktop',
        version: 'latest',
        platform: 'win32',
        arch: 'x64',
        url: '',
      }),
    ).toBe(
      'https://github.com/vercel-labs/agent-desktop/releases/download/v1.4.1/agent-desktop-v1.4.1-x86_64-pc-windows-msvc.zip',
    )

    // Local source copy
    const tmpDir = makeTempDir()
    const fakeBin = path.join(tmpDir, 'fake-agent-desktop')
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf-8')
    const outDir = path.join(tmpDir, 'out-bin')

    const copied = await mod.stageAgentDesktop({
      platform: 'darwin',
      arch: 'arm64',
      version: 'latest',
      repo: 'cubeplex-ai/agent-desktop',
      url: '',
      source: fakeBin,
      outDir,
      skipIfMissing: false,
      force: false,
    })
    expect(copied.status).toBe('copied')
    expect(fs.existsSync(path.join(outDir, 'cubeplex-agent-desktop'))).toBe(true)

    // Missing source with --skip-if-missing exits cleanly with skipped status
    const skipOutDir = path.join(tmpDir, 'skip-bin')
    const skipped = await mod.stageAgentDesktop({
      platform: 'darwin',
      arch: 'arm64',
      version: 'latest',
      repo: 'cubeplex-ai/agent-desktop',
      url: '',
      source: path.join(tmpDir, 'does-not-exist'),
      outDir: skipOutDir,
      skipIfMissing: true,
      force: false,
    })
    expect(skipped.status).toBe('skipped')
    expect(fs.existsSync(skipOutDir)).toBe(true)
  })

  it('supports interactive /pair handshake for approve and deny flows', async () => {
    const dataDir = makeTempDir()
    const policy = new PolicyEngine()
    const requests: BrowserPairingRequest[] = []
    const resolved: string[] = []
    const adapter = new BrowserAdapter(policy, {
      dataDir,
      preferredPort: 0,
      onPairingRequest: (req) => requests.push(req),
      onPairingResolved: (id) => resolved.push(id),
    })
    activeAdapters.push(adapter)
    const port = await adapter.startRelay()
    const snap = adapter.getSnapshot()

    const openPairSocket = () =>
      new WebSocket(`ws://127.0.0.1:${port}/pair`, {
        headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
      })

    // 1. Approve flow
    const approveWs = openPairSocket()
    const approveMessages: Array<Record<string, unknown>> = []
    await new Promise<void>((resolve, reject) => {
      approveWs.on('error', reject)
      approveWs.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
          approveMessages.push(msg)
          if (msg.type === 'pair_pending') {
            expect(String(msg.code)).toMatch(/^\d{3}-\d{3}$/)
            expect(requests).toHaveLength(1)
            expect(adapter.listPendingPairings()).toHaveLength(1)
            expect(adapter.respondToPairing(String(msg.requestId), true)).toBe(true)
          } else if (msg.type === 'pair_approved') {
            resolve()
          }
        } catch (err) {
          reject(err)
        }
      })
    })
    const approvedMsg = approveMessages.find((m) => m.type === 'pair_approved')
    expect(approvedMsg?.port).toBe(port)
    expect(approvedMsg?.token).toBe(snap.pairingToken)
    expect(adapter.listPendingPairings()).toHaveLength(0)
    expect(resolved).toHaveLength(1)
    approveWs.close()

    // 2. Deny flow
    const denyWs = openPairSocket()
    const denyMessages: Array<Record<string, unknown>> = []
    await new Promise<void>((resolve, reject) => {
      denyWs.on('error', reject)
      denyWs.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
          denyMessages.push(msg)
          if (msg.type === 'pair_pending') {
            expect(adapter.respondToPairing(String(msg.requestId), false)).toBe(true)
          } else if (msg.type === 'pair_denied') {
            resolve()
          }
        } catch (err) {
          reject(err)
        }
      })
    })
    expect(denyMessages.some((m) => m.type === 'pair_denied')).toBe(true)
    expect(resolved).toHaveLength(2)
    denyWs.close()
  })

  it('syncs bundled browser extension files to stable userData directory', () => {
    const sourceDir = makeTempDir()
    const dataDir = makeTempDir()
    fs.writeFileSync(path.join(sourceDir, 'manifest.json'), '{"manifest_version":3}', 'utf-8')
    fs.writeFileSync(path.join(sourceDir, 'background.js'), '// bg', 'utf-8')
    fs.writeFileSync(path.join(sourceDir, 'popup.html'), '<html></html>', 'utf-8')
    fs.writeFileSync(path.join(sourceDir, 'popup.js'), '// popup', 'utf-8')
    fs.mkdirSync(path.join(sourceDir, 'icons'), { recursive: true })
    fs.writeFileSync(path.join(sourceDir, 'icons', 'icon128.png'), 'png', 'utf-8')

    const dest = syncBundledExtensionDir(dataDir, { sourceDir })
    expect(dest).toBe(path.join(dataDir, 'browser-extension'))
    expect(fs.existsSync(path.join(dest!, 'manifest.json'))).toBe(true)
    expect(fs.existsSync(path.join(dest!, 'background.js'))).toBe(true)
    expect(fs.existsSync(path.join(dest!, 'popup.html'))).toBe(true)
    expect(fs.existsSync(path.join(dest!, 'popup.js'))).toBe(true)
    expect(fs.existsSync(path.join(dest!, 'icons', 'icon128.png'))).toBe(true)
  })
})
