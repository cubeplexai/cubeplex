import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '../utils/cn'

export interface ToolCallGroupShellProps {
  /** Whether the group should render a collapsible summary toggle. */
  collapsible: boolean
  /** True while this activity group is still actively streaming. */
  isStreaming?: boolean
  /** Summary label shown on the toggle button (e.g. "3 tool calls · 3 done"). */
  summaryLabel: string
  /** Rendered tool/thinking items inside the group. */
  children: ReactNode
  className?: string
}

/**
 * Collapsible multi-tool activity group matching Web's Beautiful-UI density:
 * - Open automatically while streaming.
 * - Collapsed by default once completed; click toggles open/closed.
 * - Single bare tool calls (`collapsible === false`) render without a wrapper toggle.
 */
export function ToolCallGroupShell({
  collapsible,
  isStreaming = false,
  summaryLabel,
  children,
  className,
}: ToolCallGroupShellProps) {
  const [userExpanded, setUserExpanded] = useState(false)
  const isExpanded = isStreaming || userExpanded
  const showList = !collapsible || isExpanded

  return (
    <div className={cn('min-w-0 max-w-full', className)}>
      {collapsible && (
        <button
          type="button"
          onClick={() => {
            if (isStreaming) return
            setUserExpanded((v) => !v)
          }}
          aria-expanded={isExpanded}
          className={cn(
            '-mx-1.5 flex w-fit max-w-full items-center gap-1 rounded-md px-1.5 py-0.5',
            'text-[12.5px] leading-5 text-muted-foreground transition-colors',
            isStreaming
              ? 'cursor-default'
              : 'cursor-pointer hover:bg-muted/70 hover:text-foreground',
          )}
        >
          {isExpanded ? (
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          ) : (
            <ChevronRight className="size-3 shrink-0 opacity-70" />
          )}
          <span className="tabular-nums">{summaryLabel}</span>
        </button>
      )}
      {showList && (
        <div className={cn('flex min-w-0 flex-col gap-px', collapsible && 'mt-0.5')}>
          {children}
        </div>
      )}
    </div>
  )
}
