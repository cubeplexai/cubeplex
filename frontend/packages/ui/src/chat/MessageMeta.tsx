import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { cn } from '../utils/cn'

function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text)
  }
  return new Promise((resolve, reject) => {
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.style.cssText = 'position:fixed;opacity:0;top:0;left:0'
      document.body.appendChild(el)
      el.focus()
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      if (ok) {
        resolve()
      } else {
        reject(new Error('execCommand failed'))
      }
    } catch (e) {
      reject(e)
    }
  })
}

export interface MetaCopyButtonProps {
  content: string
  labels?: {
    copy?: string
    copied?: string
  }
  className?: string
}

export function MetaCopyButton({ content, labels, className }: MetaCopyButtonProps) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    if (!content) return
    try {
      await copyTextToClipboard(content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard failure is non-actionable.
    }
  }

  const label = copied ? (labels?.copied ?? 'Copied') : (labels?.copy ?? 'Copy')

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      disabled={!content}
      aria-label={label}
      className={cn(
        'group/chip inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs',
        'text-muted-foreground hover:text-foreground hover:bg-muted/60',
        'disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent',
        'disabled:hover:text-muted-foreground transition-colors',
        className,
      )}
    >
      {copied ? <Check className="size-3.5 text-success-fg" /> : <Copy className="size-3.5" />}
      <span className="hidden group-hover/chip:inline">{label}</span>
    </button>
  )
}

export interface MetaModelChipProps {
  modelId?: string | null
  className?: string
}

export function MetaModelChip({ modelId, className }: MetaModelChipProps) {
  if (!modelId) return null
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md px-2 py-1 text-xs font-mono text-muted-foreground/80',
        className,
      )}
    >
      {modelId}
    </span>
  )
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export interface MetaContextUsageMeterProps {
  used: number | null | undefined
  window: number | null | undefined
  className?: string
}

export function MetaContextUsageMeter({
  used,
  window: contextWindow,
  className,
}: MetaContextUsageMeterProps) {
  if (used == null || used <= 0 || contextWindow == null || contextWindow <= 0) return null
  const pct = Math.min(100, Math.round((used / contextWindow) * 100))
  const barColor = pct >= 80 ? 'bg-danger-solid' : pct >= 50 ? 'bg-warning-solid' : 'bg-primary/70'

  return (
    <span
      title={`Context: ${formatCompactTokens(used)} / ${formatCompactTokens(contextWindow)} (${pct}%)`}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground/80',
        className,
      )}
    >
      <span className="h-1.5 w-10 overflow-hidden rounded-full bg-muted">
        <span className={cn('block h-full rounded-full', barColor)} style={{ width: `${pct}%` }} />
      </span>
      <span className="font-mono tabular-nums">{pct}%</span>
    </span>
  )
}

export interface MetaTimeChipProps {
  label: string
  title?: string
  className?: string
}

export function MetaTimeChip({ label, title, className }: MetaTimeChipProps) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center rounded-md px-2 py-1 text-xs font-mono tabular-nums text-muted-foreground/80 hover:text-foreground hover:bg-muted/60 transition-colors',
        className,
      )}
    >
      {label}
    </span>
  )
}
