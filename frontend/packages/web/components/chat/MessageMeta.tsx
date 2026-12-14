'use client'

import { useLocale, useTranslations } from 'next-intl'
import { MetaCopyButton } from '@cubeplex/ui'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { bucketRelativeTime, formatAbsoluteTime } from '@/lib/formatTime'

interface CopyButtonProps {
  // The text to copy. Empty string disables the button.
  content: string
}

export function CopyButton({ content }: CopyButtonProps) {
  const t = useTranslations('chat')
  return <MetaCopyButton content={content} labels={{ copy: t('copy'), copied: t('copied') }} />
}

interface TimeChipProps {
  // cubeloop Message.timestamp convention (epoch seconds). Null renders nothing.
  timestamp: number | null | undefined
}

export function TimeChip({ timestamp }: TimeChipProps) {
  const t = useTranslations('chat.time')
  const locale = useLocale()
  const bucket = bucketRelativeTime(timestamp)
  if (!bucket || timestamp == null) return null

  let relative: string
  switch (bucket.kind) {
    case 'justNow':
      relative = t('justNow')
      break
    case 'minutes':
      relative = t('minutesAgo', { n: bucket.n })
      break
    case 'hours':
      relative = t('hoursAgo', { n: bucket.n })
      break
    case 'days':
      relative = t('daysAgo', { n: bucket.n })
      break
    case 'date':
      relative = bucket.date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
      break
  }
  const absolute = formatAbsoluteTime(timestamp, locale)

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          type="button"
          className="inline-flex items-center rounded-md px-2 py-1 text-xs font-mono
            tabular-nums text-muted-foreground/80 hover:text-foreground
            hover:bg-muted/60 transition-colors"
        >
          {relative}
        </TooltipTrigger>
        <TooltipContent>{absolute}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
