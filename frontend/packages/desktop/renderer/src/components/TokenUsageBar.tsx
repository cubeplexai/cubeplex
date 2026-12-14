import type { UsageSummary } from '@cubeplex/core'

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

interface TokenUsageBarProps {
  usage: UsageSummary | null
}

export function TokenUsageBar({ usage }: TokenUsageBarProps) {
  if (!usage || !usage.context_window || usage.context_window <= 0) return null
  const used =
    usage.context_tokens ?? (usage.turn ? usage.turn.input_tokens + usage.turn.output_tokens : 0)
  if (used <= 0) return null
  const pct = Math.min(100, Math.round((used / usage.context_window) * 100))
  const barColor = pct >= 90 ? 'bg-destructive' : pct >= 75 ? 'bg-amber-500' : 'bg-primary/70'

  return (
    <div
      title={`Context: ${formatTokens(used)} / ${formatTokens(usage.context_window)} (${pct}%)`}
      className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground"
    >
      <span className="h-1.5 w-10 overflow-hidden rounded-full bg-muted">
        <span className={`block h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
      </span>
      <span className="font-mono text-[10px]">{pct}%</span>
    </div>
  )
}
