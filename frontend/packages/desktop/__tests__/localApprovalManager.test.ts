import { describe, expect, it, vi } from 'vitest'
import { LocalApprovalManager } from '../electron/main/localApprovalManager'

describe('LocalApprovalManager', () => {
  it('resolves pending approval via respond and notifies onResolved', async () => {
    const requested: string[] = []
    const resolved: string[] = []
    const mgr = new LocalApprovalManager({
      onRequest: (req) => requested.push(req.requestId),
      onResolved: (id) => resolved.push(id),
    })

    const promise = mgr.request({
      riskLevel: 'L2',
      namespace: 'shell',
      method: 'exec',
      target: '/tmp',
      summary: 'ls -la',
      allowTrustL1: false,
    })

    expect(requested).toHaveLength(1)
    expect(mgr.listPending()).toHaveLength(1)
    expect(mgr.respond(requested[0], 'approve_once')).toBe(true)
    expect(await promise).toBe('approve_once')
    expect(resolved).toEqual(requested)
    expect(mgr.listPending()).toHaveLength(0)
  })

  it('cancels stale requests on rpc.cancel without cancelling unrelated ones', async () => {
    const resolved: string[] = []
    const mgr = new LocalApprovalManager({
      onRequest: vi.fn(),
      onResolved: (id) => resolved.push(id),
    })

    let staleFirst = false
    const p1 = mgr.request({
      riskLevel: 'L1',
      namespace: 'fs',
      method: 'write',
      target: '/tmp/a',
      summary: 'write a',
      allowTrustL1: true,
      isStale: () => staleFirst,
    })
    const p2 = mgr.request({
      riskLevel: 'L1',
      namespace: 'fs',
      method: 'write',
      target: '/tmp/b',
      summary: 'write b',
      allowTrustL1: true,
      isStale: () => false,
    })

    staleFirst = true
    expect(mgr.cancelStale()).toBe(1)
    expect(await p1).toBe('deny')
    expect(mgr.listPending()).toHaveLength(1)
    expect(resolved).toHaveLength(1)

    expect(mgr.cancelAll()).toBe(1)
    expect(await p2).toBe('deny')
    expect(mgr.listPending()).toHaveLength(0)
    expect(resolved).toHaveLength(2)
  })
})
