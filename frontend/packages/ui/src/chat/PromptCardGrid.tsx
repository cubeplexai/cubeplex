import type { ReactNode } from 'react'
import { cn } from '../utils/cn'

export interface PromptCardItem {
  id: string
  icon: ReactNode
  title: string
  description: string
  prompt: string
}

export interface PromptCardGridProps {
  items: PromptCardItem[]
  onSelect: (prompt: string) => void
  className?: string
}

export function PromptCardGrid({ items, onSelect, className }: PromptCardGridProps) {
  return (
    <div className={cn('grid w-full max-w-2xl grid-cols-1 gap-2 sm:grid-cols-3', className)}>
      {items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          onClick={() => onSelect(item.prompt)}
          style={{ animationDelay: `${i * 30}ms` }}
          className="group flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3.5 text-left transition duration-fast hover:border-border-strong hover:bg-accent hover:-translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring animate-rise-in"
        >
          <span className="text-info-fg">{item.icon}</span>
          <span className="text-sm font-medium text-foreground">{item.title}</span>
          <span className="text-xs text-faint leading-relaxed">{item.description}</span>
        </button>
      ))}
    </div>
  )
}
