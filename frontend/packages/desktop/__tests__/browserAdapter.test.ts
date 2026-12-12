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
})
