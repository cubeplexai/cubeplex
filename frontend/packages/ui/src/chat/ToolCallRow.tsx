import type { ReactNode } from 'react'
import { AlertCircle, Check, Loader2 } from 'lucide-react'
import { cn } from '../utils/cn'

export type ToolCallStatus = 'pending' | 'success' | 'error' | 'idle'

export interface ToolCallRowProps {
  /** Leading icon (e.g. MCP logo or lucide tool icon). */
  icon: ReactNode
  /** Optional MCP/source server label shown before the tool name. */
  serverName?: string | null
  /** Humanized tool display name. */
  displayName: string
  /** Optional compact single-line parameter summary. */
  summary?: string | null
  /** Execution status driving the right-aligned indicator. */
  status: ToolCallStatus
  /** Optional formatted duration string (e.g. "0.4s", "1m2s"). */
  durationLabel?: string | null
  /** Tooltip title for the button. */
  tooltip?: string
  /** When false, renders as a non-interactive status row. */
  interactive?: boolean
  /** Optional aria-expanded for inline-expandable hosts (e.g. Desktop). */
  expanded?: boolean
  onClick?: () => void
  /** Optional slot below the row (Web: nested steps + SandboxConfirmCard; Desktop: inline I/O drawer). */
  children?: ReactNode
  className?: string
}

export function ToolCallRow({
  icon,
  serverName,
  displayName,
  summary,
  status,
  durationLabel,
  tooltip,
  interactive = true,
  expanded,
  onClick,
  children,
  className,
}: ToolCallRowProps) {
  const canClick = interactive && Boolean(onClick)
  const isPending = status === 'pending'

  return (
    <div className={className}>
      <button
        type="button"
        onClick={canClick ? onClick : undefined}
        disabled={!canClick}
        title={tooltip}
        aria-expanded={expanded}
        className={cn(
          'group flex w-full max-w-full items-center gap-2 rounded-lg border border-transparent px-2 py-1',
          'text-left text-[12px] leading-5 transition-colors',
          canClick
            ? 'cursor-pointer text-muted-foreground hover:border-border/60 hover:bg-muted/55 hover:text-foreground'
            : 'cursor-default text-muted-foreground',
        )}
      >
        {icon}

        <span className="min-w-0 flex-1 truncate">
          {serverName && (
            <span className="mr-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground/60">
              {serverName}
            </span>
          )}
          <span className={cn('font-medium', isPending ? 'text-foreground' : 'text-foreground/90')}>
            {displayName}
          </span>
          {summary && <span className="ml-2 text-muted-foreground/70">{summary}</span>}
        </span>

        <span className="ml-auto flex shrink-0 items-center gap-1 tabular-nums text-[11px] text-muted-foreground/70">
          {status === 'pending' ? (
            <>
              <Loader2 className="size-3 animate-spin opacity-70" />
              {durationLabel && <span>{durationLabel}</span>}
            </>
          ) : status === 'error' ? (
            <>
              <AlertCircle className="size-3 text-danger-fg" strokeWidth={2.25} />
              {durationLabel && <span>{durationLabel}</span>}
            </>
          ) : status === 'success' ? (
            <>
              <Check className="size-3 text-success-fg" strokeWidth={2.5} />
              {durationLabel && <span>{durationLabel}</span>}
            </>
          ) : null}
        </span>
      </button>
      {children}
    </div>
  )
}
