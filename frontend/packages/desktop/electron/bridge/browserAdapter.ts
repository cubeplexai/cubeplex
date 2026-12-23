import crypto from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { BridgeRpcError } from './fsRunner'
import type { PolicyEngine } from './policyEngine'
import {
  buildCandidatePorts,
  buildPairingUri,
  loadOrCreateRelayConfig,
  removeActiveRelayMetadata,
  writeActiveRelayMetadata,
  type RelaySecretCipher,
} from './relayDiscovery'

export interface AuthorizedBrowserTab {
  tabId: string
  url: string
  title: string
  active: boolean
}

export interface BrowserAdapterSnapshot {
  connected: boolean
  relayPort: number | null
  pairingToken: string
  pairingUri: string | null
  authorizedTabs: AuthorizedBrowserTab[]
}

export interface BrowserPairingRequest {
  requestId: string
  code: string
  origin: string
  expiresAt: string
}

export interface BrowserAdapterOptions {
  onStateChanged?: () => void
  onPairingRequest?: (req: BrowserPairingRequest) => void
  onPairingResolved?: (requestId: string) => void
  dataDir?: string
  preferredPort?: number
  fallbackPorts?: readonly number[]
  cipher?: RelaySecretCipher
  pairingToken?: string
}

interface PendingBrowserRpc {
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  tabId?: string
  externalRequestId?: string
}

const DEFAULT_BROWSER_RPC_TIMEOUT_MS = 30_000
const SCREENSHOT_BROWSER_RPC_TIMEOUT_MS = 45_000
const MIN_BROWSER_RPC_TIMEOUT_MS = 1_000
const MAX_BROWSER_RPC_TIMEOUT_MS = 120_000
const PAIRING_REQUEST_TIMEOUT_MS = 60_000

interface PendingPairingSocket {
  request: BrowserPairingRequest
  socket: WebSocket
  timer: ReturnType<typeof setTimeout>
}

function generatePairingCode(): string {
  const digits = String(crypto.randomInt(100_000, 1_000_000))
  return `${digits.slice(0, 3)}-${digits.slice(3)}`
}

function timingSafeEqualToken(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8')
  const bb = Buffer.from(b, 'utf-8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function isAllowedRelayOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  return (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://') ||
    origin.startsWith('extension://')
  )
}

function isLoopbackHostHeader(host: string | undefined, expectedPort: number | null): boolean {
  if (!host) return false
  const normalized = host.trim().toLowerCase()
  if (expectedPort !== null) {
    return normalized === `127.0.0.1:${expectedPort}` || normalized === `localhost:${expectedPort}`
  }
  return normalized.startsWith('127.0.0.1:') || normalized.startsWith('localhost:')
}

function validateSafeBrowserUrl(raw: unknown, allowAboutBlank: boolean): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new BridgeRpcError('INVALID_PARAMS', 'URL must be a non-empty string')
  }
  const trimmed = raw.trim()
  if (allowAboutBlank && trimmed === 'about:blank') return trimmed
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new BridgeRpcError('INVALID_PARAMS', `Invalid URL: ${trimmed}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BridgeRpcError(
      'PERMISSION_DENIED',
      `Disallowed URL scheme "${parsed.protocol}" (only http/https allowed)`,
    )
  }
  return parsed.toString()
}

export class BrowserAdapter {
  private readonly policy: PolicyEngine
  private readonly onStateChanged?: () => void
  private readonly onPairingRequest?: (req: BrowserPairingRequest) => void
  private readonly onPairingResolved?: (requestId: string) => void
  private readonly dataDir?: string
  private readonly preferredPort?: number
  private readonly fallbackPorts?: readonly number[]
  private readonly pairingToken: string
  private wss: WebSocketServer | null = null
  private relayPort: number | null = null
  private extSocket: WebSocket | null = null
  private authorizedTabs = new Map<string, AuthorizedBrowserTab>()
  private pending = new Map<string, PendingBrowserRpc>()
  private pendingPairings = new Map<string, PendingPairingSocket>()

  constructor(policy: PolicyEngine, opts?: BrowserAdapterOptions) {
    this.policy = policy
    this.onStateChanged = opts?.onStateChanged
    this.onPairingRequest = opts?.onPairingRequest
    this.onPairingResolved = opts?.onPairingResolved
    this.dataDir = opts?.dataDir
    this.fallbackPorts = opts?.fallbackPorts

    if (opts?.pairingToken) {
      this.pairingToken = opts.pairingToken
      this.preferredPort = opts.preferredPort
    } else if (opts?.dataDir) {
      const persisted = loadOrCreateRelayConfig(opts.dataDir, {
        cipher: opts.cipher,
        preferredPort: opts.preferredPort,
      })
      this.pairingToken = persisted.pairingToken
      this.preferredPort = opts.preferredPort ?? persisted.preferredPort
    } else {
      this.pairingToken = crypto.randomBytes(24).toString('base64url')
      this.preferredPort = opts?.preferredPort
    }
  }

  getPairingUri(): string | null {
    if (this.relayPort === null) return null
    return buildPairingUri(this.relayPort, this.pairingToken)
  }

  getSnapshot(): BrowserAdapterSnapshot {
    return {
      connected: Boolean(this.extSocket && this.extSocket.readyState === 1),
      relayPort: this.relayPort,
      pairingToken: this.pairingToken,
      pairingUri: this.getPairingUri(),
      authorizedTabs: Array.from(this.authorizedTabs.values()),
    }
  }

  isConnected(): boolean {
    return Boolean(this.extSocket && this.extSocket.readyState === 1)
  }

  listPendingPairings(): BrowserPairingRequest[] {
    return Array.from(this.pendingPairings.values()).map((entry) => entry.request)
  }

  respondToPairing(requestId: string, approved: boolean): boolean {
    const entry = this.pendingPairings.get(requestId)
    if (!entry) return false
    this.pendingPairings.delete(requestId)
    clearTimeout(entry.timer)
    try {
      if (entry.socket.readyState === 1) {
        if (approved && this.relayPort !== null) {
          entry.socket.send(
            JSON.stringify({
              type: 'pair_approved',
              requestId,
              port: this.relayPort,
              token: this.pairingToken,
            }),
          )
        } else {
          entry.socket.send(JSON.stringify({ type: 'pair_denied', requestId }))
        }
      }
      entry.socket.close(1000, approved ? 'Pairing approved' : 'Pairing denied')
    } catch {
      // ignore close errors
    }
    this.onPairingResolved?.(requestId)
    return true
  }

  private handlePairConnection(socket: WebSocket, req: IncomingMessage): void {
    for (const [oldId, oldEntry] of this.pendingPairings.entries()) {
      this.pendingPairings.delete(oldId)
      clearTimeout(oldEntry.timer)
      try {
        if (oldEntry.socket.readyState === 1) {
          oldEntry.socket.send(JSON.stringify({ type: 'pair_denied', requestId: oldId }))
        }
        oldEntry.socket.close(4002, 'Superseded by newer pairing request')
      } catch {
        // ignore
      }
      this.onPairingResolved?.(oldId)
    }

    const requestId = `bpair-${crypto.randomBytes(6).toString('hex')}`
    const code = generatePairingCode()
    const origin =
      typeof req.headers.origin === 'string' && req.headers.origin.trim()
        ? req.headers.origin.trim()
        : 'browser-extension'
    const expiresAt = new Date(Date.now() + PAIRING_REQUEST_TIMEOUT_MS).toISOString()
    const request: BrowserPairingRequest = { requestId, code, origin, expiresAt }

    const timer = setTimeout(() => {
      const active = this.pendingPairings.get(requestId)
      if (!active) return
      this.pendingPairings.delete(requestId)
      try {
        if (active.socket.readyState === 1) {
          active.socket.send(JSON.stringify({ type: 'pair_timeout', requestId }))
        }
        active.socket.close(4408, 'Pairing request timed out')
      } catch {
        // ignore
      }
      this.onPairingResolved?.(requestId)
    }, PAIRING_REQUEST_TIMEOUT_MS)

    this.pendingPairings.set(requestId, { request, socket, timer })
    if (socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'pair_pending', requestId, code, expiresAt }))
    }
    this.onPairingRequest?.(request)

    socket.on('close', () => {
      const active = this.pendingPairings.get(requestId)
      if (!active) return
      this.pendingPairings.delete(requestId)
      clearTimeout(active.timer)
      this.onPairingResolved?.(requestId)
    })
  }

  private attachSocketHandlers(wss: WebSocketServer): void {
    wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
      socket.on('error', () => {
        // Handled via close cleanup; prevent uncaught EventEmitter crash.
      })

      let reqUrl: URL
      try {
        reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      } catch {
        socket.close(1008, 'Invalid request URL')
        return
      }
      if (reqUrl.pathname === '/pair') {
        this.handlePairConnection(socket, req)
        return
      }
      const token = reqUrl.searchParams.get('token') ?? ''
      if (!timingSafeEqualToken(token, this.pairingToken)) {
        socket.close(4401, 'Invalid pairing token')
        return
      }

      if (this.extSocket && this.extSocket !== socket) {
        const prior = this.extSocket
        this.extSocket = null
        this.authorizedTabs.clear()
        this.rejectAllPending('BROWSER_EXTENSION_OFFLINE', 'Replaced by newer extension connection')
        try {
          prior.close(4002, 'Replaced by newer extension connection')
        } catch {
          // ignore
        }
      }
      this.extSocket = socket
      this.onStateChanged?.()

      socket.on('message', (raw) => {
        if (this.extSocket !== socket) return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
        } catch {
          return
        }
        if (msg.type === 'ping') {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'pong', ts: msg.ts ?? null }))
          }
          return
        }
        if (msg.type === 'tabs.update' && Array.isArray(msg.tabs)) {
          this.authorizedTabs.clear()
          for (const t of msg.tabs) {
            if (
              t &&
              typeof t === 'object' &&
              typeof (t as { tabId?: unknown }).tabId === 'string'
            ) {
              const tab = t as AuthorizedBrowserTab
              this.authorizedTabs.set(tab.tabId, {
                tabId: tab.tabId,
                url: String(tab.url ?? ''),
                title: String(tab.title ?? ''),
                active: Boolean(tab.active),
              })
            }
          }
          this.onStateChanged?.()
          return
        }
        if (msg.type === 'rpc.response' && typeof msg.request_id === 'string') {
          const entry = this.pending.get(msg.request_id)
          if (!entry) return
          this.pending.delete(msg.request_id)
          clearTimeout(entry.timer)
          if (msg.ok) {
            entry.resolve((msg.result as Record<string, unknown>) ?? {})
          } else {
            const errObj = (msg.error as { code?: string; message?: string }) ?? {}
            entry.reject(
              new BridgeRpcError(
                errObj.code ?? 'INTERNAL_ERROR',
                errObj.message ?? 'Browser RPC failed',
              ),
            )
          }
        }
      })

      socket.on('close', () => {
        if (this.extSocket === socket) {
          this.extSocket = null
          this.authorizedTabs.clear()
          this.rejectAllPending('BROWSER_EXTENSION_OFFLINE', 'Browser extension disconnected')
          this.onStateChanged?.()
        }
      })
    })
  }

  private tryBindPort(port: number): Promise<{ wss: WebSocketServer; port: number }> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port,
        verifyClient: (info, done) => {
          if (!isAllowedRelayOrigin(info.origin)) {
            done(false, 403, 'Forbidden origin')
            return
          }
          if (!isLoopbackHostHeader(info.req.headers.host, this.relayPort)) {
            done(false, 403, 'Forbidden host')
            return
          }
          try {
            const parsed = new URL(info.req.url ?? '/', 'http://127.0.0.1')
            if (parsed.pathname !== '/relay' && parsed.pathname !== '/pair') {
              done(false, 404, 'Not found')
              return
            }
          } catch {
            done(false, 400, 'Bad request URL')
            return
          }
          done(true)
        },
      })

      const onError = (err: Error) => {
        try {
          wss.close()
        } catch {
          // ignore
        }
        reject(err)
      }

      wss.once('error', onError)
      wss.once('listening', () => {
        wss.off('error', onError)
        const addr = wss.address()
        if (!addr || typeof addr === 'string') {
          wss.close()
          reject(new Error('Failed to bind browser relay server'))
          return
        }
        resolve({ wss, port: addr.port })
      })
    })
  }

  async startRelay(): Promise<number> {
    if (this.wss && this.relayPort !== null) return this.relayPort

    const candidates = buildCandidatePorts(this.preferredPort, this.fallbackPorts)
    let lastError: unknown = null

    for (const candidatePort of candidates) {
      try {
        const { wss, port } = await this.tryBindPort(candidatePort)
        this.wss = wss
        this.relayPort = port
        this.attachSocketHandlers(wss)
        if (this.dataDir) {
          writeActiveRelayMetadata(this.dataDir, port)
        }
        this.onStateChanged?.()
        return port
      } catch (err) {
        lastError = err
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code === 'EADDRINUSE' || code === 'EACCES') {
          continue
        }
        throw err
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Failed to bind browser relay server on any candidate port')
  }

  private rejectAllPending(code: string, message: string): void {
    for (const [reqId, entry] of this.pending.entries()) {
      this.pending.delete(reqId)
      clearTimeout(entry.timer)
      entry.reject(new BridgeRpcError(code, message))
    }
  }

  cancel(externalRequestId: string): void {
    for (const [reqId, entry] of this.pending.entries()) {
      if (entry.externalRequestId === externalRequestId) {
        this.pending.delete(reqId)
        clearTimeout(entry.timer)
        entry.reject(new BridgeRpcError('CANCELLED', 'Browser RPC cancelled'))
      }
    }
  }

  async disconnectTab(tabId: string): Promise<void> {
    this.authorizedTabs.delete(tabId)
    for (const [reqId, entry] of this.pending.entries()) {
      if (entry.tabId === tabId) {
        this.pending.delete(reqId)
        clearTimeout(entry.timer)
        entry.reject(new BridgeRpcError('USER_ABORTED', `Tab ${tabId} was disconnected`))
      }
    }
    if (this.extSocket && this.extSocket.readyState === 1) {
      this.extSocket.send(JSON.stringify({ type: 'tab.disconnect', tab_id: tabId }))
    }
    this.onStateChanged?.()
  }

  async disconnectAll(): Promise<void> {
    this.authorizedTabs.clear()
    this.rejectAllPending('USER_ABORTED', 'Browser session detached by kill switch')
    if (this.extSocket && this.extSocket.readyState === 1) {
      this.extSocket.send(JSON.stringify({ type: 'disconnect_all' }))
    }
    this.onStateChanged?.()
  }

  async handle(
    method: string,
    params: Record<string, unknown>,
    externalRequestId?: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.policy.isKillSwitchActive()) {
      throw new BridgeRpcError('KILL_SWITCH_ACTIVE', 'Kill switch is active')
    }
    if (!this.extSocket || this.extSocket.readyState !== 1) {
      throw new BridgeRpcError(
        'BROWSER_EXTENSION_OFFLINE',
        'CubePlex Browser Extension is not connected. Pair the extension from the Browser tab.',
      )
    }

    if (method === 'list_tabs') {
      return { tabs: Array.from(this.authorizedTabs.values()) }
    }

    const sanitizedParams: Record<string, unknown> = { ...params }
    let resolvedTabId: string | undefined

    if (method === 'open_tab') {
      sanitizedParams.url =
        params.url === undefined || params.url === null || params.url === ''
          ? 'about:blank'
          : validateSafeBrowserUrl(params.url, true)
    } else {
      if (params.tab_id !== undefined && params.tab_id !== null) {
        if (typeof params.tab_id !== 'string' || params.tab_id.trim().length === 0) {
          throw new BridgeRpcError('TAB_NOT_AUTHORIZED', 'tab_id must be a non-empty string')
        }
        if (!this.authorizedTabs.has(params.tab_id)) {
          throw new BridgeRpcError(
            'TAB_NOT_AUTHORIZED',
            `Tab ${params.tab_id} is not authorized by the user`,
          )
        }
        resolvedTabId = params.tab_id
      } else if (this.authorizedTabs.size === 0) {
        throw new BridgeRpcError(
          'TAB_NOT_AUTHORIZED',
          'No browser tabs are currently authorized. Approve a tab in the CubePlex extension.',
        )
      } else {
        resolvedTabId = this.authorizedTabs.keys().next().value
        if (resolvedTabId) {
          sanitizedParams.tab_id = resolvedTabId
        }
      }

      if (method === 'navigate') {
        sanitizedParams.url = validateSafeBrowserUrl(params.url, false)
      }
    }

    const requestId = `brpc-${crypto.randomBytes(8).toString('hex')}`
    const socket = this.extSocket
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
        ? Math.min(MAX_BROWSER_RPC_TIMEOUT_MS, Math.max(MIN_BROWSER_RPC_TIMEOUT_MS, timeoutMs))
        : method === 'screenshot'
          ? SCREENSHOT_BROWSER_RPC_TIMEOUT_MS
          : DEFAULT_BROWSER_RPC_TIMEOUT_MS
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new BridgeRpcError('RPC_TIMEOUT', `Browser RPC ${method} timed out`))
      }, effectiveTimeoutMs)

      this.pending.set(requestId, {
        resolve,
        reject,
        timer,
        tabId: resolvedTabId,
        externalRequestId,
      })
      try {
        socket.send(
          JSON.stringify({
            type: 'rpc.request',
            request_id: requestId,
            method,
            params: sanitizedParams,
          }),
        )
      } catch (err) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(
          new BridgeRpcError(
            'BROWSER_EXTENSION_OFFLINE',
            err instanceof Error ? err.message : 'Failed to send browser RPC',
          ),
        )
      }
    })
  }

  async close(): Promise<void> {
    for (const [reqId, entry] of this.pendingPairings.entries()) {
      this.pendingPairings.delete(reqId)
      clearTimeout(entry.timer)
      try {
        entry.socket.close(1001, 'Desktop shutting down')
      } catch {
        // ignore
      }
    }
    await this.disconnectAll()
    if (this.extSocket) {
      try {
        this.extSocket.close()
      } catch {
        // ignore
      }
      this.extSocket = null
    }
    if (this.wss) {
      const server = this.wss
      this.wss = null
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    if (this.dataDir) {
      removeActiveRelayMetadata(this.dataDir, process.pid)
    }
    this.relayPort = null
  }
}
