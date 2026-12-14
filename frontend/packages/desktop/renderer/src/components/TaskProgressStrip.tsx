import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  ListTodo,
  Loader2,
} from 'lucide-react'
import type { TodoItem } from '@cubeplex/core'
import { CHAT_COLUMN_CLASS } from '@cubeplex/ui'

interface TaskProgressStripProps {
  todos: TodoItem[]
  isRunning?: boolean
}

export function TaskProgressStrip({ todos, isRunning = false }: TaskProgressStripProps) {
  const [expanded, setExpanded] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!expanded) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setExpanded(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [expanded])

  if (todos.length === 0) return null

  const completed = todos.filter((t) => t.status === 'completed').length
  const allDone = completed === todos.length
  const active =
    todos.find((t) => t.status === 'in_progress') ??
    todos.find((t) => t.status === 'blocked') ??
    todos.find((t) => t.status === 'pending') ??
    null
  const pct = Math.round((completed / todos.length) * 100)

  return (
    <div ref={containerRef} className={`relative mb-1.5 text-xs ${CHAT_COLUMN_CLASS}`}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 py-1 text-left text-muted-foreground transition-colors hover:text-foreground"
      >
        <div className="flex min-w-0 items-center gap-2">
          {allDone ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
          ) : isRunning && active?.status === 'in_progress' ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
          ) : active?.status === 'blocked' ? (
            <AlertCircle className="size-3.5 shrink-0 text-amber-500" />
          ) : (
            <ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate font-medium text-foreground">
            {allDone
              ? `Tasks completed (${completed}/${todos.length})`
              : (active?.description ?? `Tasks (${completed}/${todos.length})`)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          {!allDone && (
            <span className="font-mono">
              {completed}/{todos.length}
            </span>
          )}
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </div>
      </button>
      <div
        className="h-0.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={todos.length}
        aria-valuenow={completed}
      >
        <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
      </div>

      {expanded && (
        <div className="absolute bottom-full left-0 right-0 z-40 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-card p-2 shadow-lg">
          <ul className="space-y-1">
            {todos.map((item, idx) => (
              <li key={item.id ?? `todo-${idx}`} className="flex items-start gap-2 px-1 py-0.5">
                {item.status === 'completed' ? (
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                ) : item.status === 'in_progress' && isRunning ? (
                  <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
                ) : item.status === 'blocked' ? (
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
                ) : (
                  <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" />
                )}
                <span
                  className={
                    item.status === 'completed'
                      ? 'text-muted-foreground line-through'
                      : 'text-foreground'
                  }
                >
                  {item.description}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
