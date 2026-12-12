const authorizedTabIds = new Set()
let socket = null

async function broadcastTabs() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const tabs = []
  for (const tabId of Array.from(authorizedTabIds)) {
    try {
      const tab = await chrome.tabs.get(tabId)
      tabs.push({
        tabId: String(tab.id),
        url: tab.url || '',
        title: tab.title || '',
        active: Boolean(tab.active),
      })
    } catch {
      authorizedTabIds.delete(tabId)
    }
  }
  socket.send(JSON.stringify({ type: 'tabs.update', tabs }))
}

async function detachAllTabs() {
  for (const tabId of Array.from(authorizedTabIds)) {
    try {
      await chrome.debugger.detach({ tabId })
    } catch {
      // Already detached.
    }
    authorizedTabIds.delete(tabId)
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

async function handleRpc(frame) {
  const { request_id: requestId, method, params = {} } = frame
  try {
    let tabId = params.tab_id ? Number(params.tab_id) : Array.from(authorizedTabIds)[0]
    if (method === 'open_tab') {
      const created = await chrome.tabs.create({ url: String(params.url || 'about:blank') })
      if (created.id != null) {
        authorizedTabIds.add(created.id)
        await broadcastTabs()
      }
      socket?.send(
        JSON.stringify({
          type: 'rpc.response',
          request_id: requestId,
          ok: true,
          result: { tabId: String(created.id ?? ''), url: created.url ?? '' },
        }),
      )
      return
    }

    if (tabId == null || !authorizedTabIds.has(tabId)) {
      socket?.send(
        JSON.stringify({
          type: 'rpc.response',
          request_id: requestId,
          ok: false,
          error: { code: 'TAB_NOT_AUTHORIZED', message: 'Tab is not authorized by user' },
        }),
      )
      return
    }

    await ensureAttached(tabId)
    let result = {}
    if (method === 'navigate') {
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
      const lines = nodes.map(
        (n, idx) => `- ${n.role?.value || 'node'} "${n.name?.value || ''}" [ref=e${idx}]`,
      )
      result = { url: tab.url || '', title: tab.title || '', yamlSnapshot: lines.join('\n') }
    } else {
      result = { ok: true, method, tabId: String(tabId) }
    }

    socket?.send(
      JSON.stringify({
        type: 'rpc.response',
        request_id: requestId,
        ok: true,
        result,
      }),
    )
  } catch (err) {
    socket?.send(
      JSON.stringify({
        type: 'rpc.response',
        request_id: requestId,
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: String(err?.message || err) },
      }),
    )
  }
}

function connectRelay(port, token) {
  if (socket) {
    try {
      socket.close()
    } catch {
      // ignore
    }
  }
  socket = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${encodeURIComponent(token)}`)
  socket.addEventListener('open', () => {
    void broadcastTabs()
  })
  socket.addEventListener('message', (event) => {
    let msg
    try {
      msg = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (msg.type === 'disconnect_all') {
      void detachAllTabs()
    } else if (msg.type === 'tab.disconnect' && msg.tab_id) {
      const id = Number(msg.tab_id)
      authorizedTabIds.delete(id)
      void chrome.debugger.detach({ tabId: id }).catch(() => {})
      void broadcastTabs()
    } else if (msg.type === 'rpc.request') {
      void handleRpc(msg)
    }
  })
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'pair') {
    void chrome.storage.local.set({ port: message.port, token: message.token })
    connectRelay(message.port, message.token)
    sendResponse({ ok: true })
  } else if (message.type === 'authorize_active_tab') {
    void chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      const active = tabs[0]
      if (active?.id != null) {
        authorizedTabIds.add(active.id)
        void broadcastTabs()
      }
      sendResponse({ ok: true, count: authorizedTabIds.size })
    })
    return true
  } else if (message.type === 'detach_all') {
    void detachAllTabs().then(() => sendResponse({ ok: true }))
    return true
  }
  return false
})
