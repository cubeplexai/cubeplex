import { useState } from 'react'
import { AlertTriangle, Check, HelpCircle, Loader2, ShieldAlert, X } from 'lucide-react'
import type { AskQuestion, PendingHitl } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import { t } from '../lib/i18n'

export function customInputKey(questionKey: string, optionValue: string): string {
  return `${questionKey}:${optionValue}`
}

export function canSubmitAskQuestions(
  questions: AskQuestion[],
  answers: Record<string, string | string[]>,
  customInputs: Record<string, string>,
): boolean {
  return questions.every((q) => {
    const val = answers[q.key]
    if (!q.options || q.options.length === 0) {
      if (!q.required) return true
      return typeof val === 'string' && val.trim().length > 0
    }

    if (q.multi_select) {
      const selected = Array.isArray(val) ? val : []
      if (q.required && selected.length === 0) return false
      for (const v of selected) {
        const opt = q.options.find((o) => o.value === v)
        if (opt?.allow_input && !(customInputs[customInputKey(q.key, v)] ?? '').trim()) {
          return false
        }
      }
      return true
    }

    const selectedVal = typeof val === 'string' ? val : ''
    if (!selectedVal) return !q.required
    const opt = q.options.find((o) => o.value === selectedVal)
    if (opt?.allow_input) {
      return (customInputs[customInputKey(q.key, selectedVal)] ?? '').trim().length > 0
    }
    return true
  })
}

export function buildAskUserPayload(
  questions: AskQuestion[],
  answers: Record<string, string | string[]>,
  customInputs: Record<string, string>,
): Record<string, string | string[]> {
  const payload: Record<string, string | string[]> = {}
  for (const q of questions) {
    const val = answers[q.key]
    if (!q.options || q.options.length === 0) {
      if (typeof val === 'string' && val.trim()) {
        payload[q.key] = val.trim()
      }
      continue
    }

    if (q.multi_select) {
      const selected = Array.isArray(val) ? val : []
      const mapped = selected
        .map((v) => {
          const opt = q.options?.find((o) => o.value === v)
          if (opt?.allow_input) {
            return (customInputs[customInputKey(q.key, v)] ?? '').trim()
          }
          return v
        })
        .filter((s) => s.length > 0)
      if (mapped.length > 0 || q.required) {
        payload[q.key] = mapped
      }
    } else if (typeof val === 'string' && val) {
      const opt = q.options.find((o) => o.value === val)
      if (opt?.allow_input) {
        const custom = (customInputs[customInputKey(q.key, val)] ?? '').trim()
        if (custom) payload[q.key] = custom
      } else {
        payload[q.key] = val
      }
    }
  }
  return payload
}

interface HitlCardProps {
  hitl: PendingHitl
  locale?: DesktopLocale
  onSubmitAskUser: (questionId: string, answers: Record<string, string | string[]>) => Promise<void>
  onSubmitSandboxConfirm: (
    questionId: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ) => Promise<void>
}

export function HitlCard({
  hitl,
  locale = 'en',
  onSubmitAskUser,
  onSubmitSandboxConfirm,
}: HitlCardProps) {
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [denyReason, setDenyReason] = useState('')
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({})
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({})

  if (hitl.kind === 'sandbox_confirm') {
    const handleDecision = async (decision: 'approve' | 'deny') => {
      if (submitting) return
      setSubmitting(true)
      setError(null)
      try {
        await onSubmitSandboxConfirm(
          hitl.question_id,
          decision,
          decision === 'deny' && denyReason.trim() ? denyReason.trim() : undefined,
        )
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to submit decision')
      } finally {
        setSubmitting(false)
      }
    }

    return (
      <div
        data-testid="hitl-sandbox-confirm"
        className="mx-auto my-3 max-w-3xl rounded-xl border border-amber-500/40 bg-amber-500/5 p-4 text-xs shadow-xs"
      >
        <div className="flex items-center gap-2 font-semibold text-foreground">
          <ShieldAlert className="size-4 text-amber-500" />
          <span>{t(locale, 'commandApproval')}</span>
        </div>
        <p className="mt-1 text-muted-foreground">
          The agent wants to execute a command that requires your confirmation:
        </p>
        <pre className="mt-2 overflow-x-auto rounded-md border border-border bg-card px-3 py-2 font-mono text-[11px] text-foreground">
          {hitl.command}
        </pre>
        {hitl.matched_pattern && (
          <div className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            Matched rule: {hitl.matched_pattern}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={denyReason}
            onChange={(e) => setDenyReason(e.target.value)}
            placeholder="Optional reason if denying…"
            disabled={submitting}
            className="min-w-[180px] flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
          />
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision('deny')}
            className="inline-flex items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
          >
            <X className="size-3.5" />
            <span>{t(locale, 'deny')}</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision('approve')}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Check className="size-3.5" />
            )}
            <span>{t(locale, 'approve')}</span>
          </button>
        </div>
        {error && (
          <div className="mt-2 flex items-center gap-1.5 text-destructive">
            <AlertTriangle className="size-3.5" />
            <span>{error}</span>
          </div>
        )}
      </div>
    )
  }

  const toggleMulti = (key: string, value: string) => {
    setAnswers((prev) => {
      const current = Array.isArray(prev[key]) ? prev[key] : []
      const exists = current.includes(value)
      if (exists) {
        setCustomInputs((ci) => {
          const k = customInputKey(key, value)
          if (!(k in ci)) return ci
          const next = { ...ci }
          delete next[k]
          return next
        })
      }
      return {
        ...prev,
        [key]: exists ? current.filter((v) => v !== value) : [...current, value],
      }
    })
  }

  const setSingle = (key: string, value: string) => {
    setAnswers((prev) => ({ ...prev, [key]: value }))
  }

  const canSubmit = canSubmitAskQuestions(hitl.questions, answers, customInputs)

  const handleAskSubmit = async () => {
    if (submitting || !canSubmit) return
    setSubmitting(true)
    setError(null)
    const payload = buildAskUserPayload(hitl.questions, answers, customInputs)
    try {
      await onSubmitAskUser(hitl.question_id, payload)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit answer')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      data-testid="hitl-ask-user"
      className="mx-auto my-3 max-w-3xl rounded-xl border border-primary/35 bg-primary/5 p-4 text-xs shadow-xs"
    >
      <div className="flex items-center gap-2 font-semibold text-foreground">
        <HelpCircle className="size-4 text-primary" />
        <span>{t(locale, 'agentNeedsInput')}</span>
      </div>
      <div className="mt-3 space-y-3">
        {hitl.questions.map((q) => {
          const val = answers[q.key]
          return (
            <div key={q.key} className="space-y-1.5">
              <div className="font-medium text-foreground">
                {q.prompt}
                {q.required && <span className="ml-1 text-destructive">*</span>}
              </div>
              {q.options && q.options.length > 0 ? (
                <div className="space-y-1">
                  {q.options.map((opt) => {
                    const selected = q.multi_select
                      ? Array.isArray(val) && val.includes(opt.value)
                      : val === opt.value
                    const ciKey = customInputKey(q.key, opt.value)
                    return (
                      <div key={opt.value} className="space-y-1">
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() =>
                            q.multi_select
                              ? toggleMulti(q.key, opt.value)
                              : setSingle(q.key, opt.value)
                          }
                          className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                            selected
                              ? 'border-primary bg-primary/10 text-foreground'
                              : 'border-border bg-card text-foreground hover:bg-muted'
                          }`}
                        >
                          <span
                            className={`mt-0.5 grid size-3.5 shrink-0 place-items-center rounded border ${
                              selected
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-muted-foreground/50'
                            }`}
                          >
                            {selected && <Check className="size-2.5" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium">{opt.label}</span>
                            {opt.description && (
                              <span className="block text-[11px] text-muted-foreground">
                                {opt.description}
                              </span>
                            )}
                          </span>
                        </button>
                        {opt.allow_input && selected && (
                          <input
                            type="text"
                            value={customInputs[ciKey] ?? ''}
                            onChange={(e) =>
                              setCustomInputs((prev) => ({ ...prev, [ciKey]: e.target.value }))
                            }
                            placeholder="Type your response…"
                            disabled={submitting}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <input
                  type="text"
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setSingle(q.key, e.target.value)}
                  placeholder="Type your answer…"
                  disabled={submitting}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                />
              )}
            </div>
          )
        })}
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={submitting || !canSubmit}
          onClick={() => void handleAskSubmit()}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        >
          {submitting && <Loader2 className="size-3 animate-spin" />}
          <span>{t(locale, 'submitResponse')}</span>
        </button>
      </div>
      {error && (
        <div className="mt-2 flex items-center gap-1.5 text-destructive">
          <AlertTriangle className="size-3.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
