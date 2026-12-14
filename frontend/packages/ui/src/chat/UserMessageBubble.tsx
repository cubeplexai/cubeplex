import type { ReactNode } from 'react'
import { cn } from '../utils/cn'

export interface UserMessageBubbleProps {
  /** Main message content (e.g. Web MarkdownWithCitations or Desktop MarkdownContent). */
  children: ReactNode
  /** Optional attachments rendered above the message body inside or alongside the bubble. */
  attachments?: ReactNode
  /** Hover/focus-visible meta bar (copy button, timestamp, etc.). */
  meta?: ReactNode
  dataTurnId?: string
  className?: string
  bubbleClassName?: string
}

export function UserMessageBubble({
  children,
  attachments,
  meta,
  dataTurnId,
  className,
  bubbleClassName,
}: UserMessageBubbleProps) {
  return (
    <div
      data-role="user"
      data-turn-id={dataTurnId}
      className={cn('group relative flex flex-col items-end gap-1', className)}
    >
      <div
        className={cn(
          'max-w-[88%] md:max-w-[78%] rounded-lg rounded-br-xs border border-border bg-raised px-3.5 py-2.5 text-md leading-relaxed break-words text-foreground',
          bubbleClassName,
        )}
      >
        {attachments}
        {children}
      </div>
      {meta && (
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100">
          {meta}
        </div>
      )}
    </div>
  )
}
