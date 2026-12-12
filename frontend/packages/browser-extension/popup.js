const portInput = document.getElementById('port')
const tokenInput = document.getElementById('token')
const statusEl = document.getElementById('status')

chrome.storage.local.get(['port', 'token'], (res) => {
  if (res.port) portInput.value = String(res.port)
  if (res.token) tokenInput.value = String(res.token)
})

document.getElementById('pair').addEventListener('click', () => {
  const port = Number(portInput.value)
  const token = tokenInput.value.trim()
  if (!port || !token) {
    statusEl.textContent = 'Enter relay port and pairing token.'
    return
  }
  chrome.runtime.sendMessage({ type: 'pair', port, token }, () => {
    statusEl.textContent = `Paired on 127.0.0.1:${port}`
  })
})

document.getElementById('authorize').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'authorize_active_tab' }, (res) => {
    statusEl.textContent = `Authorized tabs: ${res?.count ?? 0}`
  })
})

document.getElementById('detach').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'detach_all' }, () => {
    statusEl.textContent = 'All tabs detached.'
  })
})
