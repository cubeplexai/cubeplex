const authorizedTabIds = new Set()
const tabRefMap = new Map()
let socket = null
let keepaliveTimer = null
let detachEpoch = 0
let broadcastSeq = 0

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

async function broadcastTabs() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const seq = ++broadcastSeq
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
      })
    } catch {
      authorizedTabIds.delete(tabId)
      tabRefMap.delete(tabId)
    }
  }
  if (seq !== broadcastSeq) return
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'tabs.update', tabs }))
  }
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
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: 'rpc.response',
            request_id: requestId,
            ok: true,
            result: {
              tabId: String(created.id ?? ''),
              url: created.url || created.pendingUrl || String(url),
              authorized: false,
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

function connectRelay(port, token) {
  return new Promise((resolve) => {
    stopKeepalive()
    if (socket) {
      const prior = socket
      socket = null
      try {
        prior.close()
      } catch {
        // ignore
      }
    }

    let settled = false
    const finish = (ok, error) => {
      if (settled) return
      settled = true
      resolve(ok ? { ok: true } : { ok: false, error })
    }

    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${encodeURIComponent(token)}`)
    socket = ws

    ws.addEventListener('open', () => {
      if (socket !== ws) return
      void broadcastTabs()
      keepaliveTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
        }
      }, 20_000)
      setTimeout(() => {
        if (socket === ws && ws.readyState === WebSocket.OPEN) {
          finish(true)
        }
      }, 150)
    })

    ws.addEventListener('close', (ev) => {
      if (socket === ws) {
        socket = null
        stopKeepalive()
        void detachAllTabs()
      }
      if (!settled) {
        const reason = ev.code === 4401 ? 'Invalid pairing token' : `Relay closed (${ev.code})`
        finish(false, reason)
      }
    })

    ws.addEventListener('error', () => {
      finish(false, `Could not connect to 127.0.0.1:${port}`)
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'pair') {
    const port = Number(message.port)
    const token = typeof message.token === 'string' ? message.token.trim() : ''
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
      sendResponse({ ok: false, error: 'Invalid port or pairing token' })
      return false
    }
    void chrome.storage.local
      .set({ port, token })
      .then(() => connectRelay(port, token))
      .then((res) => sendResponse(res))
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
  if (message.type === 'detach_all') {
    void detachAllTabs()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }))
    return true
  }
  return false
})
