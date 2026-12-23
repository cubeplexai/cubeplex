const DEFAULT_RELAY_PORT = 17832

const portInput = document.getElementById('port')
const tokenInput = document.getElementById('token')
const pairingUriInput = document.getElementById('pairing-uri')
const connDotEl = document.getElementById('conn-dot')
const connLabelEl = document.getElementById('conn-label')
const toggleTabBtn = document.getElementById('toggle-tab')
const authorizeGroupBtn = document.getElementById('authorize-group')
const autoAuthorizeCheckbox = document.getElementById('auto-authorize-opened')
const detachBtn = document.getElementById('detach')
const tabListEl = document.getElementById('tab-list')
const emptyTabsEl = document.getElementById('empty-tabs')
const statusEl = document.getElementById('status')
const quickPairBtn = document.getElementById('quick-pair')
const pairCodeBoxEl = document.getElementById('pair-code-box')
const pairCodeValueEl = document.getElementById('pair-code-value')
let pairPollTimer = null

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

function formatHost(url) {
  try {
    return new URL(url).host || url
  } catch {
    return url || ''
  }
}

function renderState(state) {
  if (!state || !state.ok) return

  const connState = state.connectionState || (state.connected ? 'connected' : 'disconnected')
  connDotEl.className = `dot ${connState}`

  if (connState === 'connected') {
    connLabelEl.textContent = state.port ? `Connected · :${state.port}` : 'Connected'
  } else if (connState === 'reconnecting') {
    connLabelEl.textContent = 'Reconnecting…'
  } else if (connState === 'connecting') {
    connLabelEl.textContent = 'Connecting…'
  } else {
    connLabelEl.textContent = 'Disconnected'
  }

  const connected = Boolean(state.connected)
  if (quickPairBtn) {
    quickPairBtn.style.display = connected ? 'none' : 'block'
  }
  if (pairCodeBoxEl && pairCodeValueEl) {
    if (state.pendingPairCode && !connected) {
      pairCodeValueEl.textContent = state.pendingPairCode
      pairCodeBoxEl.classList.add('visible')
    } else {
      pairCodeBoxEl.classList.remove('visible')
    }
  }
  const activeTab = state.activeTab
  toggleTabBtn.disabled = !connected || !activeTab
  if (activeTab?.authorized) {
    toggleTabBtn.textContent = 'Revoke Current Tab'
    toggleTabBtn.classList.add('active-tab')
  } else {
    toggleTabBtn.textContent = 'Authorize Current Tab'
    toggleTabBtn.classList.remove('active-tab')
  }

  authorizeGroupBtn.disabled = !connected || !activeTab || activeTab.groupId < 0
  if (activeTab && activeTab.groupId < 0) {
    authorizeGroupBtn.title = 'Add the current tab to a Chrome tab group first'
  } else {
    authorizeGroupBtn.title = 'Authorize all tabs in the current Chrome tab group'
  }

  if (autoAuthorizeCheckbox && typeof state.autoAuthorizeOpenedTabs === 'boolean') {
    autoAuthorizeCheckbox.checked = state.autoAuthorizeOpenedTabs
  }

  const tabs = Array.isArray(state.authorizedTabs) ? state.authorizedTabs : []
  detachBtn.disabled = tabs.length === 0
  emptyTabsEl.style.display = tabs.length === 0 ? 'block' : 'none'

  tabListEl.innerHTML = ''
  for (const tab of tabs) {
    const li = document.createElement('li')
    li.className = 'tab-item'

    const meta = document.createElement('div')
    meta.className = 'tab-meta'

    const title = document.createElement('div')
    title.className = 'tab-title'
    title.textContent = tab.title || '(Untitled tab)'

    const url = document.createElement('div')
    url.className = 'tab-url'
    url.textContent = formatHost(tab.url)

    meta.appendChild(title)
    meta.appendChild(url)

    const revoke = document.createElement('button')
    revoke.className = 'revoke-btn'
    revoke.textContent = '×'
    revoke.title = 'Revoke tab access'
    revoke.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'revoke_tab', tabId: tab.tabId }, (res) => {
        if (chrome.runtime.lastError || !res?.ok) {
          statusEl.textContent = `Revoke failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
          return
        }
        renderState(res)
        statusEl.textContent = 'Tab access revoked.'
      })
    })

    li.appendChild(meta)
    li.appendChild(revoke)
    tabListEl.appendChild(li)
  }

  if (state.lastError && !connected) {
    statusEl.textContent = state.lastError
  }
}

function refreshState() {
  chrome.runtime.sendMessage({ type: 'get_state' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) return
    renderState(res)
    if (res.connected) {
      statusEl.textContent = `Connected on 127.0.0.1:${res.port}`
    } else if (res.connectionState === 'reconnecting') {
      statusEl.textContent = res.lastError || 'Waiting for CubePlex Desktop…'
    } else {
      statusEl.textContent = res.lastError || 'Not paired'
    }
  })
}

function connectWithCredentials(port, token) {
  statusEl.textContent = `Connecting to 127.0.0.1:${port}…`
  chrome.runtime.sendMessage({ type: 'pair', port, token }, (res) => {
    if (chrome.runtime.lastError) {
      statusEl.textContent = `Pairing failed: ${chrome.runtime.lastError.message}`
      refreshState()
      return
    }
    if (!res?.ok) {
      statusEl.textContent = `Pairing failed: ${res?.error || 'unknown error'}`
      refreshState()
      return
    }
    statusEl.textContent = `Paired on 127.0.0.1:${port}`
    refreshState()
  })
}

chrome.storage.local.get(['port', 'token'], (res) => {
  if (!chrome.runtime.lastError) {
    portInput.value = String(res?.port || DEFAULT_RELAY_PORT)
    if (res?.token) tokenInput.value = String(res.token)
  }
  refreshState()
})

pairingUriInput.addEventListener('input', () => {
  const parsed = parsePairingInput(pairingUriInput.value)
  if (!parsed) return
  portInput.value = String(parsed.port)
  tokenInput.value = parsed.token
  pairingUriInput.value = ''
  connectWithCredentials(parsed.port, parsed.token)
})

if (quickPairBtn) {
  quickPairBtn.addEventListener('click', () => {
    quickPairBtn.disabled = true
    statusEl.textContent = 'Requesting approval in CubePlex Desktop…'
    if (pairPollTimer) clearInterval(pairPollTimer)
    pairPollTimer = setInterval(refreshState, 400)
    chrome.runtime.sendMessage({ type: 'request_pair' }, (res) => {
      if (pairPollTimer) {
        clearInterval(pairPollTimer)
        pairPollTimer = null
      }
      quickPairBtn.disabled = false
      if (chrome.runtime.lastError || !res?.ok) {
        statusEl.textContent = chrome.runtime.lastError?.message || res?.error || 'Pairing failed.'
        refreshState()
        return
      }
      statusEl.textContent = `Connected to CubePlex Desktop on :${res.port}`
      refreshState()
    })
  })
}

document.getElementById('auto-detect').addEventListener('click', () => {
  statusEl.textContent = 'Scanning for CubePlex Desktop…'
  chrome.runtime.sendMessage({ type: 'auto_detect' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent =
        chrome.runtime.lastError?.message || res?.error || 'CubePlex Desktop not detected.'
      refreshState()
      return
    }
    portInput.value = String(res.port)
    if (res.connected) {
      statusEl.textContent = `Auto-connected on 127.0.0.1:${res.port}`
    } else {
      statusEl.textContent = `Desktop found on :${res.port}. Paste pairing token or link to connect.`
      tokenInput.focus()
    }
    refreshState()
  })
})

document.getElementById('pair').addEventListener('click', () => {
  const uriParsed = parsePairingInput(pairingUriInput.value)
  const port = uriParsed ? uriParsed.port : Number(portInput.value)
  const token = uriParsed ? uriParsed.token : tokenInput.value.trim()
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    statusEl.textContent = 'Enter a valid port (1-65535) and pairing token.'
    return
  }
  portInput.value = String(port)
  tokenInput.value = token
  pairingUriInput.value = ''
  connectWithCredentials(port, token)
})

toggleTabBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'toggle_active_tab' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent = `Tab toggle failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
      return
    }
    renderState(res)
    statusEl.textContent = res.authorized
      ? `Current tab authorized (${res.count ?? 0} total).`
      : `Current tab revoked (${res.count ?? 0} remaining).`
  })
})

authorizeGroupBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'authorize_tab_group' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent =
        chrome.runtime.lastError?.message || res?.error || 'Group authorization failed.'
      return
    }
    renderState(res)
    statusEl.textContent = `Authorized ${res.added ?? 0} tab(s) in group (${res.count ?? 0} total).`
  })
})

if (autoAuthorizeCheckbox) {
  autoAuthorizeCheckbox.addEventListener('change', () => {
    const enabled = autoAuthorizeCheckbox.checked
    chrome.runtime.sendMessage({ type: 'set_auto_authorize_opened_tabs', enabled }, (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        statusEl.textContent = `Update failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
        refreshState()
        return
      }
      renderState(res)
      statusEl.textContent = enabled
        ? 'Agent-opened tabs will auto-group under "CubePlex" and auto-authorize.'
        : 'Agent-opened tabs now require manual authorization.'
    })
  })
}

detachBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'detach_all' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent = `Detach failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
      return
    }
    renderState(res)
    statusEl.textContent = 'All tabs detached.'
  })
})
