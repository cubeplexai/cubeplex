import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Sparkle } from 'lucide-react'
import { cn, formatDuration } from '../utils/cn'

export interface ThinkingBlockLabels {
  thinking: string
  thought: string
}

export interface ThinkingBlockProps {
  thinking: string
  isStreaming?: boolean
  durationMs?: number | null
  startedAt?: number | null
  /** Optional external clock (ms) so hosts with a shared 1s ticker avoid extra intervals. */
  nowMs?: number
  labels?: Partial<ThinkingBlockLabels>
  className?: string
}

const DEFAULT_LABELS: ThinkingBlockLabels = {
  thinking: 'Thinking',
  thought: 'Thought',
}

export function ThinkingBlock({
  thinking,
  isStreaming = false,
  durationMs,
  startedAt,
  nowMs: externalNowMs,
  labels,
  className,
}: ThinkingBlockProps) {
  const [isExpanded, setIsExpanded] = useState(false)
  const [internalNow, setInternalNow] = useState(() => Date.now())
  const scrollRef = useRef<HTMLDivElement>(null)
  const prevStreamingRef = useRef(isStreaming)

  const resolvedLabels: ThinkingBlockLabels = {
    thinking: labels?.thinking ?? DEFAULT_LABELS.thinking,
    thought: labels?.thought ?? DEFAULT_LABELS.thought,
  }

  // Auto-collapse when streaming ends
  useEffect(() => {
    if (!isStreaming && prevStreamingRef.current) {
      setIsExpanded(false)
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming])

  const needsInternalTicker = isStreaming && startedAt != null && externalNowMs === undefined
  useEffect(() => {
    if (!needsInternalTicker) return
    setInternalNow(Date.now())
    const timer = window.setInterval(() => setInternalNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [needsInternalTicker])

  // Auto-scroll to bottom during streaming
  useEffect(() => {
    if (isStreaming && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [thinking, isStreaming])

  const currentNow = externalNowMs ?? internalNow
  const elapsed = isStreaming && startedAt != null ? Math.max(0, currentNow - startedAt) : 0
  const displayTime = durationMs ?? (isStreaming && startedAt != null ? elapsed : null)
  const timeLabel = displayTime != null ? formatDuration(displayTime) : null
  const title = isStreaming ? resolvedLabels.thinking : resolvedLabels.thought

  return (
    <div className={cn('min-w-0 max-w-full', className)}>
      <button
        type="button"
        onClick={() => {
          if (!isStreaming) setIsExpanded((prev) => !prev)
        }}
        aria-expanded={isStreaming ? true : isExpanded}
        aria-label={timeLabel ? `${title} ${timeLabel}` : title}
        className={cn(
          '-mx-1.5 inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5',
          'text-[12.5px] leading-5 text-muted-foreground transition-colors',
          isStreaming ? 'cursor-default' : 'cursor-pointer hover:bg-muted/70 hover:text-foreground',
        )}
      >
        {!isStreaming &&
          (isExpanded ? (
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          ) : (
            <ChevronRight className="size-3 shrink-0 opacity-70" />
          ))}
        <Sparkle
          className={cn(
            'size-3 shrink-0',
            isStreaming
              ? 'fill-primary text-primary animate-thinking-sparkle'
              : 'fill-muted-foreground/40 text-muted-foreground/80',
          )}
          strokeWidth={1.75}
        />
        <span
          className={cn(
            'font-medium tabular-nums',
            isStreaming ? 'animate-thinking-shimmer' : undefined,
          )}
        >
          {title}
          {timeLabel ? ` · ${timeLabel}` : ''}
        </span>
      </button>

      {/* Streaming: 3-line scrolling viewport with gradient mask */}
      {isStreaming && (
        <div className="mt-1 relative">
          <div
            ref={scrollRef}
            className="overflow-hidden text-[12px] leading-[1.55] whitespace-pre-wrap italic pl-2.5 border-l border-border/80 text-muted-foreground/75"
            style={{
              maxHeight: 'calc(1.55em * 3)',
              maskImage:
                'linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.45) 15%,' +
                ' rgba(0,0,0,1) 33%, rgba(0,0,0,1) 66%,' +
                ' rgba(0,0,0,0.45) 85%, transparent 100%)',
              WebkitMaskImage:
                'linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.45) 15%,' +
                ' rgba(0,0,0,1) 33%, rgba(0,0,0,1) 66%,' +
                ' rgba(0,0,0,0.45) 85%, transparent 100%)',
            }}
          >
            {thinking || resolvedLabels.thinking}
          </div>
        </div>
      )}

      {/* Completed & expanded: full content */}
      {!isStreaming && isExpanded && (
        <div className="mt-1 max-h-48 overflow-y-auto pl-2.5 border-l border-border/80">
          <p className="text-[12px] leading-relaxed whitespace-pre-wrap italic text-muted-foreground/80">
            {thinking}
          </p>
        </div>
      )}
    </div>
  )
}
