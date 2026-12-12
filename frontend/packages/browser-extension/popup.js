const portInput = document.getElementById('port')
const tokenInput = document.getElementById('token')
const statusEl = document.getElementById('status')

chrome.storage.local.get(['port', 'token'], (res) => {
  if (chrome.runtime.lastError) return
  if (res?.port) portInput.value = String(res.port)
  if (res?.token) tokenInput.value = String(res.token)
})

document.getElementById('pair').addEventListener('click', () => {
  const port = Number(portInput.value)
  const token = tokenInput.value.trim()
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    statusEl.textContent = 'Enter a valid port (1-65535) and pairing token.'
    return
  }
  statusEl.textContent = `Connecting to 127.0.0.1:${port}…`
  chrome.runtime.sendMessage({ type: 'pair', port, token }, (res) => {
    if (chrome.runtime.lastError) {
      statusEl.textContent = `Pairing failed: ${chrome.runtime.lastError.message}`
      return
    }
    if (!res?.ok) {
      statusEl.textContent = `Pairing failed: ${res?.error || 'unknown error'}`
      return
    }
    statusEl.textContent = `Paired on 127.0.0.1:${port}`
  })
})

document.getElementById('authorize').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'authorize_active_tab' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent = `Authorization failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
      return
    }
    statusEl.textContent = `Authorized tabs: ${res.count ?? 0}`
  })
})

document.getElementById('detach').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'detach_all' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent = `Detach failed: ${chrome.runtime.lastError?.message || res?.error || 'unknown error'}`
      return
    }
    statusEl.textContent = 'All tabs detached.'
  })
})
