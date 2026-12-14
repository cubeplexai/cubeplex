import { UserMessageBubble } from '@cubeplex/ui'
import { MarkdownWithCitations } from '@/components/shared/MarkdownWithCitations'
import { cn, proseClasses } from '@/lib/utils'
import { CopyButton, TimeChip } from './MessageMeta'

interface UserMessageProps {
  content: string
  timestamp?: number | null
  conversationId?: string
}

export function UserMessage({ content, timestamp, conversationId }: UserMessageProps) {
  return (
    <UserMessageBubble
      meta={
        <>
          <CopyButton content={content} />
          <TimeChip timestamp={timestamp ?? null} />
        </>
      }
    >
      <MarkdownWithCitations
        className={cn(proseClasses, '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0')}
        conversationId={conversationId}
      >
        {content}
      </MarkdownWithCitations>
    </UserMessageBubble>
  )
}
