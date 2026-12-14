import { cn } from '../utils/cn'

export interface StreamingDotsProps {
  /** Optional status text shown instead of dots (e.g. sandbox preparing or failure). */
  statusText?: string | null
  variant?: 'default' | 'error'
  className?: string
  testId?: string
}

export function StreamingDots({
  statusText,
  variant = 'default',
  className,
  testId = 'loading-indicator',
}: StreamingDotsProps) {
  return (
    <div data-testid={testId} className={cn('flex items-center gap-1 pl-1 h-6', className)}>
      {statusText ? (
        <span
          className={cn(
            'text-xs',
            variant === 'error' ? 'text-destructive' : 'text-muted-foreground animate-pulse',
          )}
        >
          {statusText}
        </span>
      ) : (
        <>
          <span className="w-1.5 h-1.5 rounded-full bg-primary animate-bounce [animation-delay:0ms]" />
          <span className="w-1.5 h-1.5 rounded-full bg-primary animate-bounce [animation-delay:150ms]" />
          <span className="w-1.5 h-1.5 rounded-full bg-primary animate-bounce [animation-delay:300ms]" />
        </>
      )}
    </div>
  )
}
