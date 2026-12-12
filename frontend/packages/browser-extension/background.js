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
    throw new Error('Element ref is required')
  }
  const refs = tabRefMap.get(tabId)
  const backendNodeId = refs?.get(ref.trim())
  if (backendNodeId == null) {
    throw new Error(`Unknown element ref "${ref}". Run snapshot first.`)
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
      await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url: String(params.url) })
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
      tabRefMap.set(tabId, refs)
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
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
        })
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
        })
      }
      result = { ok: true, tabId: String(tabId), ref: String(params.ref) }
    } else if (method === 'scroll') {
      const amount = typeof params.amount === 'number' && params.amount > 0 ? params.amount : 500
      const dir = String(params.direction || 'down')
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
      const key = String(params.key || '').trim()
      if (!key) throw new Error('key is required')
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
      })
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
      })
      result = { ok: true, tabId: String(tabId), key }
    } else if (method === 'select') {
      const backendNodeId = resolveRefBackendNodeId(tabId, params.ref)
      const values = Array.isArray(params.values) ? params.values.map(String) : []
      const resolved = await chrome.debugger.sendCommand({ tabId }, 'DOM.resolveNode', {
        backendNodeId,
      })
      const objectId = resolved?.object?.objectId
      if (!objectId) throw new Error('Could not resolve select element')
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: values }],
        functionDeclaration:
          'function(vals) { const s = new Set(vals); for (const o of this.options || []) { o.selected = s.has(o.value) || s.has(o.text); } this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); }',
      })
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
    sendRpcError(requestId, 'INTERNAL_ERROR', String(err?.message || err))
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
