import type { UsageSummary } from '@cubeplex/core'
import { MetaContextUsageMeter } from '@cubeplex/ui'

interface TokenUsageBarProps {
  usage: UsageSummary | null
}

export function TokenUsageBar({ usage }: TokenUsageBarProps) {
  if (!usage || !usage.context_window || usage.context_window <= 0) return null
  const used =
    usage.context_tokens ?? (usage.turn ? usage.turn.input_tokens + usage.turn.output_tokens : 0)
  return <MetaContextUsageMeter used={used} window={usage.context_window} />
}
