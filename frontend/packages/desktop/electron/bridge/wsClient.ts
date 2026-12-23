import WebSocket from 'ws'
import type { BrowserAdapter } from './browserAdapter'
import { BridgeRpcError, type FsRunner } from './fsRunner'
import type { GuiAutomationAdapter } from './guiAdapter'
import type { PolicyEngine } from './policyEngine'
import type { ShellRunner } from './shellRunner'
import type { SkillCacheManager } from './skillCacheManager'
import type { DesktopPlatform } from '../shared/types'

export type BridgeConnectionStatus = 'disconnected' | 'connecting' | 'connected'

interface BridgeWsClientOptions {
  appVersion: string
  platform: DesktopPlatform
  policy: PolicyEngine
  fsRunner: FsRunner
  shellRunner: ShellRunner
  browserAdapter?: BrowserAdapter
  guiAdapter?: GuiAutomationAdapter
  skillCacheManager?: SkillCacheManager
  getConnectionInfo: () => Promise<{
    baseUrl: string
    deviceId: string
    accessToken: string
  } | null>
  refreshAccessToken: () => Promise<boolean>
  onStatusChanged?: (status: BridgeConnectionStatus) => void
  onCancel?: (all: boolean) => void
  onRpcActivityChanged?: (info: { inFlightCount: number; activeAction: string | null }) => void
}

const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
const HEARTBEAT_MS = 25_000

function compactPreview(raw: unknown, maxLen = 84): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`
}

export function formatRpcActionLabel(
  namespace: string,
  method: string,
  params: Record<string, unknown>,
): string {
  if (namespace === 'shell') {
    const cmd = compactPreview(params.command)
    if (cmd) return `$ ${cmd}`
  } else if (namespace === 'fs') {
    const rawPath = compactPreview(params.path, 64)
    if (rawPath) {
      const base = rawPath.split(/[\\/]/).filter(Boolean).pop() || rawPath
      return `${namespace}.${method}: ${base}`
    }
  } else if (namespace === 'browser') {
    const rawUrl = compactPreview(params.url, 64)
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl)
        return `browser.${method}: ${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`
      } catch {
        return `browser.${method}: ${rawUrl}`
      }
    }
  } else if (namespace === 'gui') {
    const detail = compactPreview(params.app ?? params.target ?? params.text, 64)
    if (detail) return `gui.${method}: ${detail}`
  }
  return `${namespace}.${method}`
}

export class BridgeWsClient {
  private readonly opts: BridgeWsClientOptions
  private ws: WebSocket | null = null
  private status: BridgeConnectionStatus = 'disconnected'
  private stopped = true
  private connectGen = 0
  private missedPongs = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private backoffMs = INITIAL_BACKOFF_MS
  private activeRunIds = new Map<string, number>()
  private inFlightRequestIds = new Map<string, string>()

  constructor(opts: BridgeWsClientOptions) {
    this.opts = opts
  }

  getStatus(): BridgeConnectionStatus {
    return this.status
  }

  private setStatus(next: BridgeConnectionStatus): void {
    if (this.status === next) return
    this.status = next
    this.opts.onStatusChanged?.(next)
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.backoffMs = INITIAL_BACKOFF_MS
    this.connectGen += 1
    void this.connect(this.connectGen)
  }

  stop(): void {
    this.stopped = true
    this.connectGen += 1
    this.clearTimers()
    this.opts.fsRunner.killAll()
    this.opts.shellRunner.killAll()
    this.opts.guiAdapter?.killAll()
    this.opts.skillCacheManager?.killAll()
    this.opts.policy.clearManagedReadOnlyRoots()
    this.activeRunIds.clear()
    if (this.inFlightRequestIds.size > 0) {
      this.inFlightRequestIds.clear()
      this.opts.onRpcActivityChanged?.({ inFlightCount: 0, activeAction: null })
    }
    this.opts.onCancel?.(true)
    if (this.ws) {
      const old = this.ws
      this.ws = null
      try {
        old.close(1000, 'Client stopping')
      } catch {
        // ignore
      }
    }
    this.setStatus('disconnected')
  }

  sendCapabilitiesUpdate(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.sendJson({
      type: 'capabilities.update',
      capabilities: {
        fs: true,
        shell: true,
        browser: Boolean(this.opts.browserAdapter?.isConnected()),
        gui: Boolean(this.opts.guiAdapter?.isEnabled()),
      },
      authorized_roots: this.opts.policy.listRootMetadata(),
    })
  }

  triggerEmergencyStop(): void {
    this.opts.policy.activateKillSwitch()
    this.opts.fsRunner.killAll()
    this.opts.shellRunner.killAll()
    this.opts.guiAdapter?.killAll()
    this.opts.skillCacheManager?.killAll()
    this.opts.policy.clearManagedReadOnlyRoots()
    void this.opts.browserAdapter?.disconnectAll()
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({
        type: 'emergency.stop',
        run_ids: Array.from(this.activeRunIds.keys()),
        reason: 'user_kill_switch',
      })
    }
    this.activeRunIds.clear()
    this.opts.onCancel?.(true)
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload))
    }
  }

  private scheduleReconnect(expectedGen: number): void {
    if (this.stopped || expectedGen !== this.connectGen || this.reconnectTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopped && expectedGen === this.connectGen) {
        void this.connect(expectedGen)
      }
    }, delay)
  }

  private async connect(myGen: number): Promise<void> {
    if (this.stopped || myGen !== this.connectGen) return
    const info = await this.opts.getConnectionInfo()
    if (!info || this.stopped || myGen !== this.connectGen) {
      if (myGen === this.connectGen) {
        this.setStatus('disconnected')
        // Transient offline / 5xx refresh returns null while !this.stopped; retry with backoff.
        if (!this.stopped) {
          this.scheduleReconnect(myGen)
        }
      }
      return
    }

    // Close any prior socket before replacing this.ws to prevent leaks.
    if (this.ws) {
      const prior = this.ws
      this.ws = null
      try {
        prior.terminate()
      } catch {
        // ignore
      }
    }

    this.setStatus('connecting')
    this.missedPongs = 0
    const wsUrl = `${info.baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '')}/api/v1/desktop/bridge/ws`
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${info.accessToken}` },
    })
    this.ws = ws

    ws.on('open', () => {
      if (this.ws !== ws || myGen !== this.connectGen) {
        ws.terminate()
        return
      }
      this.backoffMs = INITIAL_BACKOFF_MS
      this.missedPongs = 0
      this.setStatus('connected')
      this.sendJson({
        type: 'hello',
        device_id: info.deviceId,
        app_version: this.opts.appVersion,
        platform: this.opts.platform,
        arch: process.arch,
        capabilities: {
          fs: true,
          shell: true,
          browser: Boolean(this.opts.browserAdapter?.isConnected()),
          gui: Boolean(this.opts.guiAdapter?.isEnabled()),
        },
        authorized_roots: this.opts.policy.listRootMetadata(),
      })
      this.heartbeatTimer = setInterval(() => {
        if (this.ws !== ws || myGen !== this.connectGen) return
        if (this.missedPongs >= 2) {
          ws.terminate()
          return
        }
        this.missedPongs += 1
        this.sendJson({ type: 'ping', ts: Math.floor(Date.now() / 1000) })
      }, HEARTBEAT_MS)
    })

    ws.on('message', (raw: WebSocket.RawData) => {
      if (this.ws !== ws || myGen !== this.connectGen) return
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
      } catch {
        return
      }
      this.missedPongs = 0
      const type = frame.type
      if (type === 'ping') {
        this.sendJson({ type: 'pong', ts: frame.ts ?? null })
        return
      }
      if (type === 'pong') {
        return
      }
      if (type === 'rpc.cancel' && typeof frame.request_id === 'string') {
        this.opts.fsRunner.cancel(frame.request_id)
        this.opts.shellRunner.cancel(frame.request_id)
        this.opts.browserAdapter?.cancel(frame.request_id)
        this.opts.guiAdapter?.cancel(frame.request_id)
        this.opts.onCancel?.(false)
        return
      }
      if (type === 'rpc.request') {
        void this.handleRpcRequest(frame)
      }
    })

    ws.on('close', (code: number) => {
      if (this.ws !== ws) return
      this.ws = null
      this.clearTimers()
      this.opts.fsRunner.killAll()
      this.opts.shellRunner.killAll()
      this.opts.guiAdapter?.killAll()
      this.opts.skillCacheManager?.killAll()
      this.opts.policy.clearManagedReadOnlyRoots()
      this.opts.onCancel?.(true)
      this.activeRunIds.clear()
      if (this.inFlightRequestIds.size > 0) {
        this.inFlightRequestIds.clear()
        this.opts.onRpcActivityChanged?.({ inFlightCount: 0, activeAction: null })
      }
      this.setStatus('disconnected')
      if (this.stopped || myGen !== this.connectGen) return
      // Permanent revocation/mismatch or superseded connection stops auto-reconnect.
      if (code === 4001 || code === 4002 || code === 4403) {
        return
      }
      if (code === 4401) {
        void this.opts.refreshAccessToken().then(() => {
          // If auth.onAuthChanged already restarted or stopped the client, myGen
          // will have incremented and scheduleReconnect is a safe no-op.
          if (!this.stopped && myGen === this.connectGen) {
            this.scheduleReconnect(myGen)
          }
        })
        return
      }
      this.scheduleReconnect(myGen)
    })

    ws.on('error', () => {
      // Close event handles cleanup and reconnect backoff.
    })
  }

  private async handleRpcRequest(frame: Record<string, unknown>): Promise<void> {
    const requestId = String(frame.request_id ?? '')
    const runId = String(frame.run_id ?? '')
    const conversationId = typeof frame.conversation_id === 'string' ? frame.conversation_id : ''
    const namespace = String(frame.namespace ?? '')
    const method = String(frame.method ?? '')
    const params =
      frame.params && typeof frame.params === 'object'
        ? (frame.params as Record<string, unknown>)
        : {}

    if (!requestId) return
    if (this.inFlightRequestIds.has(requestId)) {
      this.sendJson({
        type: 'rpc.response',
        request_id: requestId,
        ok: false,
        error: {
          code: 'INVALID_PARAMS',
          message: 'Duplicate in-flight request_id',
          details: {},
        },
      })
      return
    }
    const actionLabel = formatRpcActionLabel(namespace, method, params)
    this.inFlightRequestIds.set(requestId, actionLabel)
    this.opts.onRpcActivityChanged?.({
      inFlightCount: this.inFlightRequestIds.size,
      activeAction: actionLabel,
    })
    if (runId) {
      this.activeRunIds.set(runId, (this.activeRunIds.get(runId) ?? 0) + 1)
    }

    try {
      let result: Record<string, unknown>
      if (namespace === 'fs') {
        result = await this.opts.fsRunner.handle(method, params, requestId, conversationId)
      } else if (namespace === 'browser' && this.opts.browserAdapter) {
        const timeoutMs = typeof frame.timeout_ms === 'number' ? frame.timeout_ms : undefined
        result = await this.opts.browserAdapter.handle(method, params, requestId, timeoutMs)
      } else if (namespace === 'gui' && this.opts.guiAdapter) {
        result = await this.opts.guiAdapter.handle(requestId, method, params)
      } else if (namespace === 'skills' && this.opts.skillCacheManager) {
        result = await this.opts.skillCacheManager.handle(method, params, conversationId)
      } else if (namespace === 'shell' && method === 'execute') {
        result = await this.opts.shellRunner.execute(requestId, params, (stream, data) => {
          this.sendJson({
            type: 'rpc.chunk',
            request_id: requestId,
            stream,
            data,
          })
        })
      } else {
        throw new BridgeRpcError('INVALID_PARAMS', `Unsupported RPC: ${namespace}.${method}`)
      }
      this.sendJson({
        type: 'rpc.response',
        request_id: requestId,
        ok: true,
        result,
      })
    } catch (err) {
      const code = err instanceof BridgeRpcError ? err.code : 'INTERNAL_ERROR'
      const message = err instanceof Error ? err.message : 'RPC execution failed'
      const details = err instanceof BridgeRpcError ? err.details : {}
      this.sendJson({
        type: 'rpc.response',
        request_id: requestId,
        ok: false,
        error: { code, message, details },
      })
    } finally {
      this.inFlightRequestIds.delete(requestId)
      const remaining = Array.from(this.inFlightRequestIds.values())
      this.opts.onRpcActivityChanged?.({
        inFlightCount: remaining.length,
        activeAction: remaining.length > 0 ? remaining[remaining.length - 1] : null,
      })
      if (runId) {
        const nextCount = (this.activeRunIds.get(runId) ?? 1) - 1
        if (nextCount <= 0) {
          this.activeRunIds.delete(runId)
        } else {
          this.activeRunIds.set(runId, nextCount)
        }
      }
    }
  }
}
