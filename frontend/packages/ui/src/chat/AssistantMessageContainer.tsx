import type { ReactNode } from 'react'
import { cn } from '../utils/cn'
import { ASSISTANT_CONTENT_MAX_CLASS } from './chatLayout'

export interface AssistantMessageContainerProps {
  /** Main assistant message content rendered directly on canvas (no card border). */
  children?: ReactNode
  /** Whether to render the main content wrapper (false when empty before first token). */
  showContent?: boolean
  /** Hover/focus-visible meta bar (copy, token usage, memory chip, fork, time). */
  meta?: ReactNode
  /** Optional streaming indicator rendered below content while run is active. */
  streamingIndicator?: ReactNode
  dataTurnId?: string
  className?: string
  contentClassName?: string
}

export function AssistantMessageContainer({
  children,
  showContent = true,
  meta,
  streamingIndicator,
  dataTurnId,
  className,
  contentClassName,
}: AssistantMessageContainerProps) {
  return (
    <div
      data-role="assistant"
      data-turn-id={dataTurnId}
      className={cn('group space-y-2', className)}
    >
      {showContent && (
        <div className={cn(ASSISTANT_CONTENT_MAX_CLASS, 'space-y-2', contentClassName)}>
          {children}
          {meta && (
            <div className="flex flex-wrap items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100">
              {meta}
            </div>
          )}
        </div>
      )}
      {streamingIndicator && (
        <div className={cn(ASSISTANT_CONTENT_MAX_CLASS, 'space-y-2')}>{streamingIndicator}</div>
      )}
    </div>
  )
}
