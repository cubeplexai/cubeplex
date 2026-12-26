const authorizedTabIds = new Set()
const tabRefMap = new Map()
let socket = null
let keepaliveTimer = null
let reconnectTimer = null
let reconnectAttempts = 0
let detachEpoch = 0
let broadcastSeq = 0
let connectionState = 'disconnected' // 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
let currentPort = null
let currentToken = ''
let connectAttemptId = 0
let pairAttemptId = 0
let lastError = ''
let manualDisconnect = false
let pendingPairCode = null
let activePairSocket = null

const DEFAULT_RELAY_PORT = 17832
const FALLBACK_RELAY_PORTS = Array.from({ length: 11 }, (_, idx) => DEFAULT_RELAY_PORT + idx)
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const PROBE_TIMEOUT_MS = 600
const STORAGE_KEY_AUTO_AUTHORIZE_OPENED_TABS = 'autoAuthorizeOpenedTabs'
const AGENT_TAB_GROUP_TITLE = 'CubePlex'
const AGENT_TAB_GROUP_COLOR = 'blue'

const SUPPORTED_TAB_METHODS = new Set([
  'navigate',
  'screenshot',
  'snapshot',
  'click',
  'type',
  'scroll',
  'press_key',
  'select',
])

const ALLOWED_SCROLL_DIRECTIONS = new Set(['up', 'down', 'left', 'right'])

const CDP_KEY_DEFS = {
  Enter: {
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    text: '\r',
    unmodifiedText: '\r',
  },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
}

class RpcError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

async function dispatchCdpKey(tabId, rawKey) {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new RpcError('INVALID_PARAMS', 'key is required')
  }
  const normalized = rawKey === ' ' ? ' ' : rawKey.trim()
  if (!normalized) {
    throw new RpcError('INVALID_PARAMS', 'key is required')
  }
  const known = CDP_KEY_DEFS[normalized]
  let downPayload
  let upPayload
  if (known) {
    downPayload = { type: 'keyDown', ...known }
    upPayload = {
      type: 'keyUp',
      key: known.key,
      code: known.code,
      windowsVirtualKeyCode: known.windowsVirtualKeyCode,
    }
  } else if (normalized.length === 1) {
    const vk = normalized.toUpperCase().charCodeAt(0)
    downPayload = {
      type: 'keyDown',
      key: normalized,
      text: normalized,
      unmodifiedText: normalized,
      windowsVirtualKeyCode: vk,
    }
    upPayload = { type: 'keyUp', key: normalized, windowsVirtualKeyCode: vk }
  } else {
    downPayload = { type: 'keyDown', key: normalized }
    upPayload = { type: 'keyUp', key: normalized }
  }
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', downPayload)
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', upPayload)
}

function isSafeBrowserUrl(raw, allowAboutBlank) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false
  const trimmed = raw.trim()
  if (allowAboutBlank && trimmed === 'about:blank') return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function stopKeepalive() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function computeBackoffDelayMs(attempt) {
  const base = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(attempt, 6))
  const jitter = Math.floor(Math.random() * 250)
  return base + jitter
}

function updateActionBadge() {
  if (!chrome.action?.setBadgeText) return
  try {
    if (connectionState === 'connected') {
      const count = authorizedTabIds.size
      void chrome.action.setBadgeText({ text: count > 0 ? String(count) : 'ON' })
      void chrome.action.setBadgeBackgroundColor({ color: '#16a34a' })
    } else if (connectionState === 'reconnecting' || connectionState === 'connecting') {
      void chrome.action.setBadgeText({ text: '…' })
      void chrome.action.setBadgeBackgroundColor({ color: '#d97706' })
    } else {
      void chrome.action.setBadgeText({ text: '' })
    }
  } catch {
    // Ignore badge API errors in restricted contexts.
  }
}

function setConnectionState(nextState, errorMessage = '') {
  connectionState = nextState
  lastError = errorMessage
  updateActionBadge()
}

function parsePairingInput(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const port = Number(parsed.port ?? parsed.relayPort)
      const token = String(parsed.token ?? parsed.pairingToken ?? '').trim()
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && token) {
        return { port, token }
      }
      return null
    } catch {
      return null
    }
  }

  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed)
      if (url.protocol !== 'cubeplex-pair:') return null
      const port = Number(url.searchParams.get('port'))
      const token = (url.searchParams.get('token') || '').trim()
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && token) {
        return { port, token }
      }
      return null
    } catch {
      return null
    }
  }

  if (trimmed.includes('port=') && trimmed.includes('token=')) {
    const params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed)
    const port = Number(params.get('port'))
    const token = (params.get('token') || '').trim()
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && token) {
      return { port, token }
    }
  }

  return null
}

async function getAuthorizedTabsSnapshot() {
  const tabs = []
  for (const tabId of Array.from(authorizedTabIds)) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!authorizedTabIds.has(tabId)) continue
      tabs.push({
        tabId: String(tab.id),
        url: tab.url || '',
        title: tab.title || '',
        active: Boolean(tab.active),
        groupId: typeof tab.groupId === 'number' ? tab.groupId : -1,
      })
    } catch {
      authorizedTabIds.delete(tabId)
      tabRefMap.delete(tabId)
    }
  }
  return tabs
}

async function broadcastTabs() {
  updateActionBadge()
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const seq = ++broadcastSeq
  const tabs = await getAuthorizedTabsSnapshot()
  if (seq !== broadcastSeq) return
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: 'tabs.update',
        tabs: tabs.map(({ tabId, url, title, active }) => ({ tabId, url, title, active })),
      }),
    )
  }
  updateActionBadge()
}

async function detachAllTabs() {
  detachEpoch += 1
  broadcastSeq += 1
  const toDetach = Array.from(authorizedTabIds)
  authorizedTabIds.clear()
  tabRefMap.clear()
  for (const tabId of toDetach) {
    try {
      await chrome.debugger.detach({ tabId })
    } catch {
      // Already detached.
    }
  }
  await broadcastTabs()
}

async function ensureAttached(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3')
  } catch (err) {
    if (!String(err?.message || '').includes('Another debugger is already attached')) {
      throw err
    }
  }
}

function resolveRefBackendNodeId(tabId, ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new RpcError('INVALID_PARAMS', 'Element ref is required')
  }
  const refs = tabRefMap.get(tabId)
  const backendNodeId = refs?.get(ref.trim())
  if (backendNodeId == null) {
    throw new RpcError('INVALID_PARAMS', `Unknown element ref "${ref}". Run snapshot first.`)
  }
  return backendNodeId
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null && authorizedTabIds.has(source.tabId)) {
    authorizedTabIds.delete(source.tabId)
    tabRefMap.delete(source.tabId)
    void broadcastTabs()
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  if (authorizedTabIds.has(tabId)) {
    authorizedTabIds.delete(tabId)
    tabRefMap.delete(tabId)
    void broadcastTabs()
  }
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!authorizedTabIds.has(tabId)) return
  if (changeInfo.url || changeInfo.status === 'loading') {
    tabRefMap.delete(tabId)
  }
  if (changeInfo.url || changeInfo.title) {
    void broadcastTabs()
  }
})

function sendRpcError(requestId, code, message) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: 'rpc.response',
        request_id: requestId,
        ok: false,
        error: { code, message },
      }),
    )
  }
}

async function isAutoAuthorizeOpenedTabsEnabled() {
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEY_AUTO_AUTHORIZE_OPENED_TABS])
    return stored?.[STORAGE_KEY_AUTO_AUTHORIZE_OPENED_TABS] !== false
  } catch {
    return true
  }
}

async function assignTabToAgentGroup(tab) {
  if (tab?.id == null || typeof chrome.tabs?.group !== 'function') return -1
  try {
    let targetGroupId = -1
    if (typeof chrome.tabGroups?.query === 'function') {
      const query = { title: AGENT_TAB_GROUP_TITLE }
      if (typeof tab.windowId === 'number') {
        query.windowId = tab.windowId
      }
      const existing = await chrome.tabGroups.query(query)
      if (Array.isArray(existing) && existing.length > 0 && typeof existing[0]?.id === 'number') {
        targetGroupId = existing[0].id
      }
    }
    if (targetGroupId >= 0) {
      await chrome.tabs.group({ groupId: targetGroupId, tabIds: [tab.id] })
      return targetGroupId
    }
    const createdGroupId = await chrome.tabs.group({ tabIds: [tab.id] })
    if (typeof chrome.tabGroups?.update === 'function' && typeof createdGroupId === 'number') {
      await chrome.tabGroups.update(createdGroupId, {
        title: AGENT_TAB_GROUP_TITLE,
        color: AGENT_TAB_GROUP_COLOR,
      })
    }
    return typeof createdGroupId === 'number' ? createdGroupId : -1
  } catch {
    return -1
  }
}

async function handleRpc(frame) {
  const { request_id: requestId, method, params = {} } = frame
  const startEpoch = detachEpoch
  try {
    if (method === 'open_tab') {
      const url =
        params.url === undefined || params.url === null || params.url === ''
          ? 'about:blank'
          : params.url
      if (!isSafeBrowserUrl(url, true)) {
        sendRpcError(requestId, 'PERMISSION_DENIED', 'Disallowed URL scheme for open_tab')
        return
      }
      const created = await chrome.tabs.create({ url: String(url) })
      const autoAuthorize = await isAutoAuthorizeOpenedTabsEnabled()
      let authorized = false
      let groupId = -1
      if (autoAuthorize && created?.id != null) {
        groupId = await assignTabToAgentGroup(created)
        if (detachEpoch === startEpoch) {
          authorizedTabIds.add(created.id)
          authorized = true
          await broadcastTabs()
        }
      }
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: 'rpc.response',
            request_id: requestId,
            ok: true,
            result: {
              tabId: String(created.id ?? ''),
              url: created.url || created.pendingUrl || String(url),
              authorized,
              ...(groupId >= 0 ? { groupId } : {}),
            },
          }),
        )
      }
      return
    }

    let tabId
    if (params.tab_id !== undefined && params.tab_id !== null) {
      if (typeof params.tab_id !== 'string' || params.tab_id.trim().length === 0) {
        sendRpcError(requestId, 'TAB_NOT_AUTHORIZED', 'Invalid tab_id')
        return
      }
      tabId = Number(params.tab_id)
    } else {
      tabId = Array.from(authorizedTabIds)[0]
    }

    if (!Number.isInteger(tabId) || !authorizedTabIds.has(tabId)) {
      sendRpcError(requestId, 'TAB_NOT_AUTHORIZED', 'Tab is not authorized by user')
      return
    }

    if (!SUPPORTED_TAB_METHODS.has(method)) {
      sendRpcError(requestId, 'INVALID_PARAMS', `Unsupported browser method: ${String(method)}`)
      return
    }
    if (method === 'navigate' && !isSafeBrowserUrl(params.url, false)) {
      sendRpcError(requestId, 'PERMISSION_DENIED', 'Disallowed URL scheme for navigate')
      return
    }

    await ensureAttached(tabId)
    if (detachEpoch !== startEpoch || !authorizedTabIds.has(tabId)) {
      try {
        await chrome.debugger.detach({ tabId })
      } catch {
        // ignore
      }
      sendRpcError(requestId, 'USER_ABORTED', 'Tab authorization was revoked')
      return
    }

    let result = {}
    if (method === 'navigate') {
      tabRefMap.delete(tabId)
      const nav = await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', {
        url: String(params.url),
      })
      if (nav?.errorText) {
        throw new RpcError('NAVIGATION_FAILED', String(nav.errorText))
      }
      result = { ok: true, tabId: String(tabId) }
    } else if (method === 'screenshot') {
      const shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
        format: 'png',
      })
      const tab = await chrome.tabs.get(tabId)
      result = { image_b64: shot.data, mime_type: 'image/png', url: tab.url || '' }
    } else if (method === 'snapshot') {
      const tree = await chrome.debugger.sendCommand({ tabId }, 'Accessibility.getFullAXTree')
      const tab = await chrome.tabs.get(tabId)
      const nodes = (tree.nodes || []).slice(0, 200)
      const refs = new Map()
      const lines = nodes.map((n, idx) => {
        const ref = `e${idx}`
        if (typeof n.backendDOMNodeId === 'number') {
          refs.set(ref, n.backendDOMNodeId)
        }
        return `- ${n.role?.value || 'node'} "${n.name?.value || ''}" [ref=${ref}]`
      })
      if (detachEpoch === startEpoch && authorizedTabIds.has(tabId)) {
        tabRefMap.set(tabId, refs)
      }
      result = { url: tab.url || '', title: tab.title || '', yamlSnapshot: lines.join('\n') }
    } else if (method === 'click') {
      const backendNodeId = resolveRefBackendNodeId(tabId, params.ref)
      await chrome.debugger.sendCommand({ tabId }, 'DOM.scrollIntoViewIfNeeded', { backendNodeId })
      const box = await chrome.debugger.sendCommand({ tabId }, 'DOM.getBoxModel', { backendNodeId })
      const quad = box?.model?.content
      if (!Array.isArray(quad) || quad.length < 8) {
        throw new Error('Could not determine element coordinates')
      }
      const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
      const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount: 1,
      })
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: 1,
      })
      result = { ok: true, tabId: String(tabId), ref: String(params.ref) }
    } else if (method === 'type') {
      const backendNodeId = resolveRefBackendNodeId(tabId, params.ref)
      await chrome.debugger.sendCommand({ tabId }, 'DOM.focus', { backendNodeId })
      await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', {
        text: String(params.text ?? ''),
      })
      if (params.submit === true) {
        await dispatchCdpKey(tabId, 'Enter')
      }
      result = { ok: true, tabId: String(tabId), ref: String(params.ref) }
    } else if (method === 'scroll') {
      const dir = String(params.direction || '')
      if (!ALLOWED_SCROLL_DIRECTIONS.has(dir)) {
        throw new RpcError('INVALID_PARAMS', 'direction must be up, down, left, or right')
      }
      const amount = typeof params.amount === 'number' && params.amount > 0 ? params.amount : 500
      const deltaY = dir === 'down' ? amount : dir === 'up' ? -amount : 0
      const deltaX = dir === 'right' ? amount : dir === 'left' ? -amount : 0
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: 100,
        y: 100,
        deltaX,
        deltaY,
      })
      result = { ok: true, tabId: String(tabId), direction: dir, amount }
    } else if (method === 'press_key') {
      await dispatchCdpKey(tabId, params.key)
      result = { ok: true, tabId: String(tabId), key: String(params.key) }
    } else if (method === 'select') {
      const backendNodeId = resolveRefBackendNodeId(tabId, params.ref)
      if (!Array.isArray(params.values) || params.values.length === 0) {
        throw new RpcError('INVALID_PARAMS', 'values must be a non-empty array')
      }
      const values = params.values.map(String)
      const resolved = await chrome.debugger.sendCommand({ tabId }, 'DOM.resolveNode', {
        backendNodeId,
      })
      const objectId = resolved?.object?.objectId
      if (!objectId) throw new Error('Could not resolve select element')
      try {
        const callRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value: values }],
          functionDeclaration:
            'function(vals) { if (!this.options) { throw new Error("Target element is not a <select>"); } const s = new Set(vals); for (const o of this.options) { o.selected = s.has(o.value) || s.has(o.text); } this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); }',
        })
        if (callRes?.exceptionDetails) {
          throw new Error(callRes.exceptionDetails.text || 'Failed to select option')
        }
      } finally {
        void chrome.debugger
          .sendCommand({ tabId }, 'Runtime.releaseObject', { objectId })
          .catch(() => {})
      }
      result = { ok: true, tabId: String(tabId), ref: String(params.ref), values }
    }

    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'rpc.response',
          request_id: requestId,
          ok: true,
          result,
        }),
      )
    }
  } catch (err) {
    const code = err instanceof RpcError ? err.code : 'INTERNAL_ERROR'
    sendRpcError(requestId, code, String(err?.message || err))
  }
}

function scheduleReconnect() {
  clearReconnectTimer()
  if (manualDisconnect || !currentPort || !currentToken) return
  const delayMs = computeBackoffDelayMs(reconnectAttempts)
  reconnectAttempts += 1
  setConnectionState('reconnecting', lastError || `Reconnecting to 127.0.0.1:${currentPort}…`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (manualDisconnect || !currentPort || !currentToken) return
    void connectRelay(currentPort, currentToken, { isReconnect: true })
  }, delayMs)
}

function connectRelay(port, token, opts = {}) {
  return new Promise((resolve) => {
    const retryOnFailure = opts.retryOnFailure !== false
    const startConnectId = retryOnFailure ? ++connectAttemptId : connectAttemptId
    const myPairId = retryOnFailure ? 0 : ++pairAttemptId

    if (retryOnFailure) {
      clearReconnectTimer()
      stopKeepalive()
      manualDisconnect = false
      currentPort = port
      currentToken = token
      if (socket) {
        const prior = socket
        socket = null
        try {
          prior.close()
        } catch {
          // ignore
        }
      }
      setConnectionState(opts.isReconnect ? 'reconnecting' : 'connecting', '')
    }

    let settled = false
    const isSuperseded = () =>
      retryOnFailure
        ? startConnectId !== connectAttemptId
        : myPairId !== pairAttemptId || startConnectId !== connectAttemptId
    const finish = (ok, error, superseded = false) => {
      if (settled) return
      settled = true
      resolve(ok ? { ok: true, port } : { ok: false, error, superseded })
    }

    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${encodeURIComponent(token)}`)
    if (retryOnFailure) {
      socket = ws
    }

    ws.addEventListener('open', () => {
      if (isSuperseded() || (retryOnFailure && socket !== ws)) {
        try {
          ws.close()
        } catch {
          // ignore
        }
        finish(false, 'Superseded by newer connection attempt', true)
        return
      }
      setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (isSuperseded()) {
          try {
            ws.close()
          } catch {
            // ignore
          }
          finish(false, 'Superseded by newer connection attempt', true)
          return
        }
        if (!retryOnFailure) {
          // Promote verified manual pair socket and cleanly retire any live socket.
          connectAttemptId += 1
          clearReconnectTimer()
          stopKeepalive()
          manualDisconnect = false
          const livePrior = socket
          currentPort = port
          currentToken = token
          socket = ws
          if (livePrior && livePrior !== ws) {
            try {
              livePrior.close()
            } catch {
              // ignore
            }
          }
        } else if (socket !== ws) {
          return
        }
        reconnectAttempts = 0
        setConnectionState('connected', '')
        void broadcastTabs()
        keepaliveTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
          }
        }, 20_000)
        finish(true)
      }, 150)
    })

    ws.addEventListener('close', (ev) => {
      const wasActive = socket === ws
      if (wasActive) {
        socket = null
        stopKeepalive()
        void detachAllTabs()
      }
      const isAuthFailure = ev.code === 4401
      const reason = isAuthFailure ? 'Invalid pairing token' : `Relay closed (${ev.code})`
      if (!settled) {
        finish(false, reason, isSuperseded())
      }
      if (wasActive) {
        if (isAuthFailure || manualDisconnect) {
          setConnectionState('disconnected', isAuthFailure ? reason : '')
        } else {
          lastError = reason
          scheduleReconnect()
        }
      }
    })

    ws.addEventListener('error', () => {
      finish(false, `Could not connect to 127.0.0.1:${port}`, isSuperseded())
    })

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg.type === 'pong') {
        return
      }
      if (msg.type === 'disconnect_all') {
        void detachAllTabs()
      } else if (msg.type === 'tab.disconnect' && msg.tab_id) {
        const id = Number(msg.tab_id)
        authorizedTabIds.delete(id)
        tabRefMap.delete(id)
        void chrome.debugger.detach({ tabId: id }).catch(() => {})
        void broadcastTabs()
      } else if (msg.type === 'rpc.request') {
        void handleRpc(msg)
      }
    })
  })
}

function probePort(port, token) {
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const probeToken = token || '__cubeplex_probe__'
    let ws
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${encodeURIComponent(probeToken)}`)
    } catch {
      done({ found: false })
      return
    }

    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // ignore
      }
      done({ found: false })
    }, PROBE_TIMEOUT_MS)

    ws.addEventListener('open', () => {
      // Wait briefly to see if server immediately closes with 4401.
      setTimeout(() => {
        if (!settled) {
          try {
            ws.close()
          } catch {
            // ignore
          }
          done({ found: true, tokenValid: Boolean(token) })
        }
      }, 120)
    })

    ws.addEventListener('close', (ev) => {
      if (ev.code === 4401) {
        done({ found: true, tokenValid: false })
      } else {
        done({ found: false })
      }
    })

    ws.addEventListener('error', () => {
      done({ found: false })
    })
  })
}

async function autoDetectDesktop() {
  if (socket && socket.readyState === WebSocket.OPEN && currentPort) {
    return { ok: true, port: currentPort, connected: true }
  }

  const stored = await chrome.storage.local.get(['port', 'token'])
  const savedPort = Number(stored?.port)
  const savedToken = typeof stored?.token === 'string' ? stored.token.trim() : ''

  const candidates = []
  if (Number.isInteger(savedPort) && savedPort >= 1 && savedPort <= 65535) {
    candidates.push(savedPort)
  }
  for (const p of FALLBACK_RELAY_PORTS) {
    if (!candidates.includes(p)) candidates.push(p)
  }

  for (const port of candidates) {
    const res = await probePort(port, savedToken)
    if (!res.found) continue

    await chrome.storage.local.set({ port })
    if (res.tokenValid && savedToken) {
      const conn = await connectRelay(port, savedToken)
      if (conn.ok) {
        return { ok: true, port, connected: true }
      }
    }
    return { ok: true, port, connected: false, needsToken: true }
  }

  return {
    ok: false,
    error: `CubePlex Desktop not detected on ports ${DEFAULT_RELAY_PORT}–${FALLBACK_RELAY_PORTS[FALLBACK_RELAY_PORTS.length - 1]}.`,
  }
}

async function initAutoConnect() {
  try {
    const startId = connectAttemptId
    const stored = await chrome.storage.local.get(['port', 'token'])
    if (startId !== connectAttemptId || (socket && socket.readyState === WebSocket.OPEN)) {
      return
    }
    const port = Number(stored?.port)
    const token = typeof stored?.token === 'string' ? stored.token.trim() : ''
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && token) {
      const res = await connectRelay(port, token, { isReconnect: true })
      if (!res.ok && !res.superseded && res.error !== 'Invalid pairing token' && !socket) {
        scheduleReconnect()
      }
    }
  } catch {
    // Ignore storage bootstrap errors.
  }
}

function openInteractivePairOnPort(port) {
  return new Promise((resolve) => {
    let settled = false
    let opened = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      if (activePairSocket === ws) {
        activePairSocket = null
        pendingPairCode = null
      }
      resolve(result)
    }

    let ws
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/pair`)
    } catch {
      finish({ ok: false, unreachable: true })
      return
    }

    if (activePairSocket) {
      try {
        activePairSocket.close()
      } catch {
        // ignore
      }
    }
    activePairSocket = ws

    const connectTimer = setTimeout(() => {
      if (!opened) {
        try {
          ws.close()
        } catch {
          // ignore
        }
        finish({ ok: false, unreachable: true })
      }
    }, PROBE_TIMEOUT_MS)

    ws.addEventListener('open', () => {
      opened = true
      clearTimeout(connectTimer)
    })

    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data || '{}'))
      } catch {
        return
      }
      if (msg.type === 'pair_pending' && typeof msg.code === 'string') {
        pendingPairCode = msg.code
        return
      }
      if (msg.type === 'pair_approved' && msg.port && msg.token) {
        const approvedPort = Number(msg.port)
        const approvedToken = String(msg.token)
        void connectRelay(approvedPort, approvedToken, { retryOnFailure: false }).then(
          async (conn) => {
            if (conn?.ok) {
              await chrome.storage.local.set({ port: approvedPort, token: approvedToken })
              finish({ ok: true, port: approvedPort, connected: true })
            } else {
              finish({ ok: false, error: conn?.error || 'Relay connect failed after approval' })
            }
          },
        )
        return
      }
      if (msg.type === 'pair_denied') {
        finish({ ok: false, error: 'Pairing denied in CubePlex Desktop.' })
        return
      }
      if (msg.type === 'pair_timeout') {
        finish({ ok: false, error: 'Pairing request timed out. Please try again.' })
      }
    })

    ws.addEventListener('close', () => {
      finish(opened ? { ok: false, error: 'Pairing cancelled.' } : { ok: false, unreachable: true })
    })

    ws.addEventListener('error', () => {
      finish({ ok: false, unreachable: true })
    })
  })
}

async function requestInteractivePairing() {
  if (socket && socket.readyState === WebSocket.OPEN && currentPort) {
    return { ok: true, port: currentPort, connected: true }
  }

  // First try reconnecting with any already-saved credentials.
  const stored = await chrome.storage.local.get(['port', 'token'])
  const savedPort = Number(stored?.port)
  const savedToken = typeof stored?.token === 'string' ? stored.token.trim() : ''
  if (Number.isInteger(savedPort) && savedPort >= 1 && savedPort <= 65535 && savedToken) {
    const conn = await connectRelay(savedPort, savedToken, { retryOnFailure: false })
    if (conn?.ok) {
      return { ok: true, port: savedPort, connected: true }
    }
  }

  const candidates = []
  if (Number.isInteger(savedPort) && savedPort >= 1 && savedPort <= 65535) {
    candidates.push(savedPort)
  }
  for (const p of FALLBACK_RELAY_PORTS) {
    if (!candidates.includes(p)) candidates.push(p)
  }

  for (const port of candidates) {
    const res = await openInteractivePairOnPort(port)
    if (!res.unreachable) {
      return res
    }
  }

  return {
    ok: false,
    error: 'CubePlex Desktop is not running. Open CubePlex Desktop first and try again.',
  }
}

async function buildPopupState() {
  const authorizedTabs = await getAuthorizedTabsSnapshot()
  let activeTab = null
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const active = tabs[0]
    if (active?.id != null) {
      activeTab = {
        tabId: String(active.id),
        title: active.title || '',
        url: active.url || '',
        authorized: authorizedTabIds.has(active.id),
        groupId: typeof active.groupId === 'number' ? active.groupId : -1,
      }
    }
  } catch {
    activeTab = null
  }

  const autoAuthorizeOpenedTabs = await isAutoAuthorizeOpenedTabsEnabled()

  return {
    ok: true,
    connectionState,
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
    port: currentPort,
    lastError,
    pendingPairCode,
    autoAuthorizeOpenedTabs,
    authorizedTabs,
    activeTab,
  }
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void initAutoConnect()
  })
}
if (chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    void initAutoConnect()
  })
}
void initAutoConnect()

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'get_state') {
    void buildPopupState()
      .then((state) => sendResponse(state))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'request_pair') {
    void requestInteractivePairing()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'auto_detect') {
    void autoDetectDesktop()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'pair') {
    let port = Number(message.port)
    let token = typeof message.token === 'string' ? message.token.trim() : ''
    if (typeof message.uri === 'string' && message.uri.trim()) {
      const parsed = parsePairingInput(message.uri)
      if (!parsed) {
        sendResponse({ ok: false, error: 'Invalid pairing link or JSON payload' })
        return false
      }
      port = parsed.port
      token = parsed.token
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
      sendResponse({ ok: false, error: 'Invalid port or pairing token' })
      return false
    }
    void connectRelay(port, token, { retryOnFailure: false })
      .then(async (res) => {
        if (res?.ok) {
          await chrome.storage.local.set({ port, token })
        }
        sendResponse(res)
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'authorize_active_tab') {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      sendResponse({ ok: false, error: 'Not connected to Desktop. Click Connect first.' })
      return false
    }
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then((tabs) => {
        const active = tabs[0]
        if (active?.id != null) {
          authorizedTabIds.add(active.id)
          void broadcastTabs()
        }
        sendResponse({ ok: true, count: authorizedTabIds.size })
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'toggle_active_tab') {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      sendResponse({ ok: false, error: 'Not connected to Desktop. Connect first.' })
      return false
    }
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(async (tabs) => {
        const active = tabs[0]
        if (active?.id == null) {
          sendResponse({ ok: false, error: 'No active tab found.' })
          return
        }
        let authorized = false
        if (authorizedTabIds.has(active.id)) {
          authorizedTabIds.delete(active.id)
          tabRefMap.delete(active.id)
          try {
            await chrome.debugger.detach({ tabId: active.id })
          } catch {
            // Already detached.
          }
        } else {
          authorizedTabIds.add(active.id)
          authorized = true
        }
        await broadcastTabs()
        const state = await buildPopupState()
        sendResponse({ ...state, authorized, count: authorizedTabIds.size })
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'authorize_tab_group') {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      sendResponse({ ok: false, error: 'Not connected to Desktop. Connect first.' })
      return false
    }
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(async (tabs) => {
        const active = tabs[0]
        if (active?.id == null) {
          sendResponse({ ok: false, error: 'No active tab found.' })
          return
        }
        const groupId = typeof active.groupId === 'number' ? active.groupId : -1
        if (groupId < 0) {
          sendResponse({
            ok: false,
            error: 'Current tab is not in a Chrome tab group.',
          })
          return
        }
        const groupTabs = await chrome.tabs.query({ groupId })
        for (const t of groupTabs) {
          if (t.id != null) {
            authorizedTabIds.add(t.id)
          }
        }
        await broadcastTabs()
        const state = await buildPopupState()
        sendResponse({
          ...state,
          added: groupTabs.length,
          count: authorizedTabIds.size,
        })
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'revoke_tab') {
    const tabId = Number(message.tabId)
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: 'Invalid tabId' })
      return false
    }
    authorizedTabIds.delete(tabId)
    tabRefMap.delete(tabId)
    void chrome.debugger
      .detach({ tabId })
      .catch(() => {})
      .then(() => broadcastTabs())
      .then(() => buildPopupState())
      .then((state) => sendResponse(state))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'set_auto_authorize_opened_tabs') {
    const enabled = Boolean(message.enabled)
    void chrome.storage.local
      .set({ [STORAGE_KEY_AUTO_AUTHORIZE_OPENED_TABS]: enabled })
      .then(() => buildPopupState())
      .then((state) => sendResponse(state))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  if (message.type === 'detach_all') {
    void detachAllTabs()
      .then(() => buildPopupState())
      .then((state) => sendResponse(state))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }

  return false
})
