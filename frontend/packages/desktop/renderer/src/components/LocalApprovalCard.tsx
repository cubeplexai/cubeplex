import { Check, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type { DesktopLocale, LocalApprovalDecision, LocalApprovalRequest } from '@shared/types'
import { t } from '../lib/i18n'

interface LocalApprovalCardProps {
  request: LocalApprovalRequest
  locale: DesktopLocale
  onRespond: (requestId: string, decision: LocalApprovalDecision) => void
}

export function LocalApprovalCard({ request, locale, onRespond }: LocalApprovalCardProps) {
  return (
    <div
      data-testid="local-approval-card"
      className="fixed bottom-20 right-6 z-50 w-[380px] max-w-[calc(100vw-2rem)] rounded-xl border border-amber-500/50 bg-card p-4 text-xs shadow-2xl"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-foreground">
          <ShieldAlert className="size-4 text-amber-500" />
          <span>
            {t(locale, 'localApprovalTitle')} ({request.riskLevel})
          </span>
        </div>
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {request.namespace}.{request.method}
        </span>
      </div>
      <p className="mt-2 break-words font-mono text-[11px] leading-relaxed text-foreground">
        {request.summary}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => onRespond(request.requestId, 'deny')}
          className="inline-flex items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/20"
        >
          <X className="size-3.5" />
          <span>{t(locale, 'deny')}</span>
        </button>
        {request.allowTrustL1 && (
          <button
            type="button"
            onClick={() => onRespond(request.requestId, 'trust_session')}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/80"
          >
            <ShieldCheck className="size-3.5" />
            <span>{t(locale, 'trustSession')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => onRespond(request.requestId, 'approve_once')}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
        >
          <Check className="size-3.5" />
          <span>{t(locale, 'approveOnce')}</span>
        </button>
      </div>
    </div>
  )
}
