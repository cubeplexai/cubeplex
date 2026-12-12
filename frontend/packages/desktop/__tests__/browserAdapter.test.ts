import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserAdapter } from '../electron/bridge/browserAdapter'
import { PolicyEngine } from '../electron/bridge/policyEngine'

const activeAdapters: BrowserAdapter[] = []

afterEach(async () => {
  for (const a of activeAdapters.splice(0)) {
    await a.close()
  }
})

describe('BrowserAdapter', () => {
  it('enforces pairing token, tab authorization, RPC forwarding, and kill-switch detach', async () => {
    const policy = new PolicyEngine()
    const adapter = new BrowserAdapter(policy)
    activeAdapters.push(adapter)

    const port = await adapter.startRelay()
    const { pairingToken } = adapter.getSnapshot()

    // Invalid token is rejected with 4401.
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/relay?token=wrong`)
    const badClose = await new Promise<number>((resolve) => {
      badWs.on('close', (code) => resolve(code))
    })
    expect(badClose).toBe(4401)

    // Valid token connects.
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${pairingToken}`)
    await new Promise<void>((resolve) => extWs.on('open', () => resolve()))

    let receivedDisconnectAll = false
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
      if (msg.type === 'disconnect_all') {
        receivedDisconnectAll = true
      } else if (msg.type === 'rpc.request' && msg.method === 'snapshot') {
        extWs.send(
          JSON.stringify({
            type: 'rpc.response',
            request_id: msg.request_id,
            ok: true,
            result: {
              url: 'https://cubeplex.ai',
              title: 'CubePlex',
              yamlSnapshot: '- main [ref=e0]',
            },
          }),
        )
      }
    })

    // Authorize tab-1.
    extWs.send(
      JSON.stringify({
        type: 'tabs.update',
        tabs: [{ tabId: 'tab-1', url: 'https://cubeplex.ai', title: 'CubePlex', active: true }],
      }),
    )
    await new Promise((r) => setTimeout(r, 30))

    // Unauthorized tab-2 is rejected locally with TAB_NOT_AUTHORIZED.
    await expect(adapter.handle('snapshot', { tab_id: 'tab-2' })).rejects.toThrow(/not authorized/i)

    // Authorized tab-1 succeeds.
    const snap = await adapter.handle('snapshot', { tab_id: 'tab-1' })
    expect(snap.yamlSnapshot).toBe('- main [ref=e0]')

    // disconnectAll detaches all tabs and notifies extension.
    await adapter.disconnectAll()
    await new Promise((r) => setTimeout(r, 30))
    expect(receivedDisconnectAll).toBe(true)
    expect(adapter.getSnapshot().authorizedTabs).toEqual([])
    extWs.close()
  })

  it('rejects web origins (CSWSH), unsafe URL schemes, invalid tab_id, and cancels in-flight RPCs', async () => {
    const policy = new PolicyEngine()
    const adapter = new BrowserAdapter(policy)
    activeAdapters.push(adapter)

    const port = await adapter.startRelay()
    const { pairingToken } = adapter.getSnapshot()

    // Web page Origin is rejected at HTTP upgrade (403).
    const evilWs = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${pairingToken}`, {
      headers: { Origin: 'https://evil.example' },
    })
    const upgradeStatus = await new Promise<number>((resolve) => {
      evilWs.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
    })
    expect(upgradeStatus).toBe(403)

    // Extension Origin connects cleanly.
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${pairingToken}`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    })
    await new Promise<void>((resolve) => extWs.on('open', () => resolve()))
    extWs.send(
      JSON.stringify({
        type: 'tabs.update',
        tabs: [{ tabId: 'tab-1', url: 'https://cubeplex.ai', title: 'CubePlex', active: true }],
      }),
    )
    await new Promise((r) => setTimeout(r, 30))

    // Unsafe schemes are blocked locally.
    await expect(adapter.handle('open_tab', { url: 'file:///etc/passwd' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(
      adapter.handle('navigate', { tab_id: 'tab-1', url: 'javascript:alert(1)' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Non-string or empty tab_id is rejected instead of falling back to first tab.
    await expect(adapter.handle('snapshot', { tab_id: '' })).rejects.toMatchObject({
      code: 'TAB_NOT_AUTHORIZED',
    })
    await expect(adapter.handle('snapshot', { tab_id: 123 })).rejects.toMatchObject({
      code: 'TAB_NOT_AUTHORIZED',
    })

    // In-flight RPC is rejected when cancelled via externalRequestId.
    const pendingRpc = adapter.handle('snapshot', { tab_id: 'tab-1' }, 'ext-req-9')
    adapter.cancel('ext-req-9')
    await expect(pendingRpc).rejects.toMatchObject({ code: 'CANCELLED' })

    extWs.close()
  })

  it('disconnectTab aborts tab-bound RPCs without cancelling an in-flight open_tab', async () => {
    const policy = new PolicyEngine()
    const adapter = new BrowserAdapter(policy)
    activeAdapters.push(adapter)

    const port = await adapter.startRelay()
    const { pairingToken } = adapter.getSnapshot()
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${pairingToken}`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    })
    await new Promise<void>((resolve) => extWs.on('open', () => resolve()))

    let disconnectedTabId: string | null = null
    let openTabRequestId: string | null = null
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>
      if (msg.type === 'tab.disconnect') {
        disconnectedTabId = String(msg.tab_id)
      } else if (msg.type === 'rpc.request' && msg.method === 'open_tab') {
        openTabRequestId = String(msg.request_id)
      }
    })

    extWs.send(
      JSON.stringify({
        type: 'tabs.update',
        tabs: [{ tabId: 'tab-1', url: 'https://cubeplex.ai', title: 'CubePlex', active: true }],
      }),
    )
    await new Promise((r) => setTimeout(r, 30))

    const tabSnap = adapter.handle('snapshot', { tab_id: 'tab-1' })
    const openTab = adapter.handle('open_tab', { url: 'https://example.com' })
    await new Promise((r) => setTimeout(r, 30))

    await adapter.disconnectTab('tab-1')
    await expect(tabSnap).rejects.toMatchObject({ code: 'USER_ABORTED' })
    await new Promise((r) => setTimeout(r, 30))
    expect(disconnectedTabId).toBe('tab-1')

    expect(openTabRequestId).not.toBeNull()
    extWs.send(
      JSON.stringify({
        type: 'rpc.response',
        request_id: openTabRequestId,
        ok: true,
        result: { tabId: 'tab-2', url: 'https://example.com', authorized: false },
      }),
    )
    await expect(openTab).resolves.toEqual({
      tabId: 'tab-2',
      url: 'https://example.com',
      authorized: false,
    })

    extWs.close()
  })
})
