import type { ReactNode } from 'react'
import { ChevronDown, ChevronRight, Terminal } from 'lucide-react'
import { cn } from '../utils/cn'
import { ASSISTANT_CONTENT_MAX_CLASS } from './chatLayout'

export interface BackgroundTaskNoticeRowProps {
  /** Primary label (e.g. "Background task" / "后台任务"). */
  label: string
  /** Optional task description or summary shown beside the label. */
  description?: string | null
  /** State badge (e.g. "Delivered" / "已送达"). */
  stateLabel?: string | null
  /** Tooltip text for the button. */
  tooltip?: string
  /** Optional expanded state for inline-expandable hosts (e.g. Desktop). */
  expanded?: boolean
  onClick?: () => void
  /** Optional expandable detail content rendered below the row (e.g. Desktop inline summary). */
  children?: ReactNode
  className?: string
}

export function BackgroundTaskNoticeRow({
  label,
  description,
  stateLabel,
  tooltip,
  expanded,
  onClick,
  children,
  className,
}: BackgroundTaskNoticeRowProps) {
  const interactive = Boolean(onClick)
  const Chevron = expanded ? ChevronDown : ChevronRight

  return (
    <div className={cn(ASSISTANT_CONTENT_MAX_CLASS, className)}>
      <button
        type="button"
        onClick={onClick}
        disabled={!interactive}
        aria-expanded={expanded}
        className={cn(
          'flex w-full max-w-full items-center gap-2 text-xs',
          'rounded-lg border border-transparent px-2 py-1 text-left leading-5',
          'text-muted-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring',
          interactive
            ? 'cursor-pointer hover:border-border/60 hover:bg-muted/55 hover:text-foreground'
            : 'cursor-default',
        )}
      >
        <Terminal aria-hidden className="size-3.5 shrink-0 opacity-70" />
        <span className="min-w-0 flex-1 truncate" title={tooltip ?? (description || label)}>
          <span className="font-medium text-foreground/90">{label}</span>
          {description && <span className="ml-2 text-muted-foreground">{description}</span>}
        </span>
        {stateLabel && (
          <span className="shrink-0 text-2xs text-muted-foreground">{stateLabel}</span>
        )}
        {interactive && <Chevron aria-hidden className="size-3 shrink-0" />}
      </button>
      {children}
    </div>
  )
}
