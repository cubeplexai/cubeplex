import type { LocalApprovalDecision, LocalApprovalRequest } from '../shared/types'

interface PendingEntry {
  payload: LocalApprovalRequest
  resolve: (decision: LocalApprovalDecision) => void
  isStale?: () => boolean
}

export class LocalApprovalManager {
  private readonly pending = new Map<string, PendingEntry>()
  private seq = 0
  private readonly onRequest: (req: LocalApprovalRequest) => void
  private readonly onResolved: (requestId: string) => void

  constructor(opts: {
    onRequest: (req: LocalApprovalRequest) => void
    onResolved: (requestId: string) => void
  }) {
    this.onRequest = opts.onRequest
    this.onResolved = opts.onResolved
  }

  listPending(): LocalApprovalRequest[] {
    return Array.from(this.pending.values()).map((entry) => entry.payload)
  }

  request(
    req: Omit<LocalApprovalRequest, 'requestId'> & { isStale?: () => boolean },
  ): Promise<LocalApprovalDecision> {
    if (req.isStale?.()) {
      return Promise.resolve('deny')
    }
    const requestId = `local-approval-${++this.seq}-${Date.now()}`
    const payload: LocalApprovalRequest = {
      requestId,
      riskLevel: req.riskLevel,
      namespace: req.namespace,
      method: req.method,
      target: req.target,
      summary: req.summary,
      allowTrustL1: req.allowTrustL1,
      ...(req.allowRuleSuggestion ? { allowRuleSuggestion: req.allowRuleSuggestion } : {}),
    }
    return new Promise<LocalApprovalDecision>((resolve) => {
      this.pending.set(requestId, { payload, resolve, isStale: req.isStale })
      this.onRequest(payload)
    })
  }

  respond(requestId: string, decision: LocalApprovalDecision): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    this.pending.delete(requestId)
    entry.resolve(decision)
    this.onResolved(requestId)
    return true
  }

  cancelStale(): number {
    let count = 0
    for (const [id, entry] of this.pending.entries()) {
      if (entry.isStale?.()) {
        this.pending.delete(id)
        entry.resolve('deny')
        this.onResolved(id)
        count += 1
      }
    }
    return count
  }

  cancelAll(): number {
    let count = 0
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      entry.resolve('deny')
      this.onResolved(id)
      count += 1
    }
    return count
  }
}
