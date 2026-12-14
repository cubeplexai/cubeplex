import { useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ListTodo,
  Loader2,
} from 'lucide-react'
import type { TodoItem } from '@cubeplex/core'

interface TaskProgressStripProps {
  todos: TodoItem[]
}

export function TaskProgressStrip({ todos }: TaskProgressStripProps) {
  const [expanded, setExpanded] = useState(false)
  if (todos.length === 0) return null

  const completed = todos.filter((t) => t.status === 'completed').length
  const active = todos.find((t) => t.status === 'in_progress')

  return (
    <div className="mx-auto mb-2 max-w-3xl rounded-lg border border-border bg-card text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-muted/50"
      >
        <div className="flex min-w-0 items-center gap-2">
          {active ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate font-medium text-foreground">
            {active ? active.description : `Tasks (${completed}/${todos.length})`}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-mono">
            {completed}/{todos.length}
          </span>
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </div>
      </button>
      {expanded && (
        <ul className="space-y-1 border-t border-border/60 px-3 py-2">
          {todos.map((item, idx) => (
            <li key={item.id ?? `todo-${idx}`} className="flex items-start gap-2">
              {item.status === 'completed' ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
              ) : item.status === 'in_progress' ? (
                <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
              ) : item.status === 'blocked' ? (
                <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
              ) : (
                <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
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
      )}
    </div>
  )
}
