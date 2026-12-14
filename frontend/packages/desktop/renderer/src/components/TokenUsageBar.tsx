import { useEffect, useRef, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import type { UsageSummary } from '@cubeplex/core'
import { MetaContextUsageMeter } from '@cubeplex/ui'
import type { DesktopLocale } from '@shared/types'
import { t } from '../lib/i18n'

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function cacheHitRate(input: number, cacheRead: number): string {
  const denom = input + cacheRead
  if (denom <= 0) return '0.0%'
  return `${((cacheRead / denom) * 100).toFixed(1)}%`
}

function progressColor(pct: number): string {
  if (pct >= 80) return 'bg-danger-solid'
  if (pct >= 50) return 'bg-warning-solid'
  return 'bg-success-solid'
}

interface TokenUsageBarProps {
  usage: UsageSummary | null
  locale?: DesktopLocale
}

export function TokenUsageBar({ usage, locale = 'en' }: TokenUsageBarProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!usage) return null
  const turn = usage.turn ?? null
  const session = usage.session ?? null
  const ctxWindow = usage.context_window ?? null
  const ctxTokens = usage.context_tokens ?? (turn ? turn.input_tokens + turn.output_tokens : null)
  const ctxPct =
    ctxTokens != null && ctxTokens > 0 && ctxWindow != null && ctxWindow > 0
      ? (ctxTokens / ctxWindow) * 100
      : null

  if (!turn && !session && ctxPct === null) return null

  return (
    <>
      {(turn || session) && (
        <div ref={containerRef} className="relative inline-flex">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={t(locale, 'tokenUsage')}
            className="group/chip inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <BarChart3 aria-hidden className="size-3.5" />
            <span className="hidden group-hover/chip:inline">{t(locale, 'tokenUsage')}</span>
          </button>

          {open && (
            <div className="absolute bottom-full left-0 z-40 mb-1.5 w-72 space-y-3 rounded-lg border border-border bg-popover px-3 py-2.5 text-xs text-muted-foreground shadow-lg">
              {turn && (
                <div>
                  <div className="mb-1 font-medium text-foreground/70">
                    {t(locale, 'turnLabel')}
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-0.5">
                    <span>{t(locale, 'inputTokens')}</span>
                    <span className="text-right font-mono tabular-nums">
                      {formatTokenCount(turn.input_tokens)}
                    </span>
                    <span>{t(locale, 'outputTokens')}</span>
                    <span className="text-right font-mono tabular-nums">
                      {formatTokenCount(turn.output_tokens)}
                    </span>
                    <span>{t(locale, 'cacheHitRate')}</span>
                    <span className="text-right font-mono tabular-nums">
                      {cacheHitRate(turn.input_tokens, turn.cache_read_tokens)}
                    </span>
                  </div>
                </div>
              )}

              {session && (
                <div>
                  <div className="mb-1 font-medium text-foreground/70">
                    {t(locale, 'sessionLabel')}
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-0.5">
                    <span>{t(locale, 'totalTokens')}</span>
                    <span className="text-right font-mono tabular-nums">
                      {formatTokenCount(session.total_input_tokens + session.total_output_tokens)}
                    </span>
                    <span>{t(locale, 'cacheHitRate')}</span>
                    <span className="text-right font-mono tabular-nums">
                      {cacheHitRate(session.total_input_tokens, session.total_cache_read_tokens)}
                    </span>
                  </div>
                  {ctxPct !== null && (
                    <div className="mt-1.5">
                      <div className="mb-0.5 flex items-center justify-between">
                        <span>{t(locale, 'contextWindow')}</span>
                        <span className="font-mono tabular-nums">{ctxPct.toFixed(1)}%</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full transition-all ${progressColor(ctxPct)}`}
                          style={{ width: `${Math.min(ctxPct, 100)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <MetaContextUsageMeter used={ctxTokens} window={ctxWindow} />
    </>
  )
}
