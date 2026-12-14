import type { DragEventHandler, MouseEventHandler, ReactNode } from 'react'
import { ArrowUp, Loader2 } from 'lucide-react'
import { cn } from '../utils/cn'

export interface ComposerShellProps {
  /** Popovers / command menus positioned relative to the shell (e.g. slash menu, skills/MCP pickers). */
  overlays?: ReactNode
  /** Optional strip above the textarea inside the shell (e.g. skill chips, attachment chips). */
  header?: ReactNode
  /** The textarea / input control itself. */
  children: ReactNode
  /** Left side of the bottom action row (e.g. + add menu, Desktop execution target switcher). */
  leftActions?: ReactNode
  /** Right side of the bottom action row (e.g. model picker, send/stop button). */
  rightActions?: ReactNode
  /** Highlights the shell border when dragging files over it. */
  isDragging?: boolean
  onMouseDown?: MouseEventHandler<HTMLDivElement>
  onDragOver?: DragEventHandler<HTMLDivElement>
  onDragLeave?: DragEventHandler<HTMLDivElement>
  onDrop?: DragEventHandler<HTMLDivElement>
  className?: string
}

export function ComposerShell({
  overlays,
  header,
  children,
  leftActions,
  rightActions,
  isDragging = false,
  onMouseDown,
  onDragOver,
  onDragLeave,
  onDrop,
  className,
}: ComposerShellProps) {
  return (
    <div
      className={cn(
        'relative flex flex-col rounded-lg border border-border bg-raised pt-3 pb-1.5 shadow-sm transition duration-base',
        'focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/20',
        'has-[[aria-expanded=true]]:border-border-strong has-[[aria-expanded=true]]:ring-2 has-[[aria-expanded=true]]:ring-ring/20',
        isDragging && 'border-primary ring-2 ring-primary/30',
        className,
      )}
      onMouseDown={onMouseDown}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {overlays}
      {header}
      {children}
      {(leftActions || rightActions) && (
        <div className="flex items-end gap-1 px-2 pt-1 pb-0.5">
          {leftActions}
          {rightActions && <div className="ml-auto flex items-end gap-1">{rightActions}</div>}
        </div>
      )}
    </div>
  )
}

export interface ComposerStopButtonProps {
  onClick: () => void
  ariaLabel?: string
  testId?: string
  className?: string
}

export function ComposerStopButton({
  onClick,
  ariaLabel = 'Stop',
  testId = 'stop-button',
  className,
}: ComposerStopButtonProps) {
  return (
    <button
      data-testid={testId}
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      className={cn(
        'group relative flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-all duration-fast hover:bg-primary/80 active:scale-[0.94]',
        className,
      )}
    >
      <Loader2 className="absolute inset-0 m-auto size-5 animate-spin opacity-90" />
      <span className="relative size-2 rounded-xs bg-primary-foreground transition-transform group-hover:scale-110" />
    </button>
  )
}

export interface ComposerSendButtonProps {
  onClick: () => void
  disabled?: boolean
  active?: boolean
  loading?: boolean
  ariaLabel?: string
  title?: string
  testId?: string
  className?: string
}

export function ComposerSendButton({
  onClick,
  disabled = false,
  active = false,
  loading = false,
  ariaLabel = 'Send',
  title,
  testId = 'send-button',
  className,
}: ComposerSendButtonProps) {
  return (
    <button
      data-testid={testId}
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      title={title}
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md transition-all duration-fast active:scale-[0.94]',
        active
          ? 'bg-primary text-primary-foreground hover:bg-primary/80'
          : 'bg-muted text-muted-foreground',
        'disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100',
        className,
      )}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-3.5" />}
    </button>
  )
}
