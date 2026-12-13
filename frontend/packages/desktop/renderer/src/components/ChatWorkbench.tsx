import { useState } from 'react'
import { Cloud, Laptop, PanelRight, Send, Shield, Square } from 'lucide-react'
import { getTextContent, type ExecutionTargetType, type Message } from '@cubeplex/core'
import type { DesktopPlatform } from '@shared/types'

export type ApprovalMode = 'ask' | 'trust_session' | 'full_auto'

interface ChatWorkbenchProps {
  title: string
  messages: Message[]
  isStreaming: boolean
  error: string | null
  executionTarget: ExecutionTargetType
  onChangeExecutionTarget: (target: ExecutionTargetType) => void
  approvalMode: ApprovalMode
  onChangeApprovalMode: (mode: ApprovalMode) => void
  hasLocalDevice: boolean
  platform: DesktopPlatform
  rightPanelOpen: boolean
  onToggleRightPanel: () => void
  onSend: (content: string) => Promise<boolean>
  onStop: () => void
}

export function ChatWorkbench({
  title,
  messages,
  isStreaming,
  error,
  executionTarget,
  onChangeExecutionTarget,
  approvalMode,
  onChangeApprovalMode,
  hasLocalDevice,
  platform,
  rightPanelOpen,
  onToggleRightPanel,
  onSend,
  onStop,
}: ChatWorkbenchProps) {
  const [draft, setDraft] = useState('')

  const submit = async () => {
    const trimmed = draft.trim()
    if (!trimmed || isStreaming) return
    setDraft('')
    const accepted = await onSend(trimmed).catch(() => false)
    if (!accepted) {
      setDraft(trimmed)
    }
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Minimal header aligned with spec */}
      <header className="drag-region flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
        <h2 className="truncate text-sm font-medium text-foreground">
          {title || 'New conversation'}
        </h2>
        <div className="no-drag flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleRightPanel}
            aria-label="Toggle workspace panel"
            className={`grid size-7 place-items-center rounded-md border transition-colors ${
              rightPanelOpen
                ? 'border-border bg-muted text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            <PanelRight className="size-4" />
          </button>
        </div>
      </header>

      {/* Message stream */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-3xl space-y-5">
          {messages.length === 0 ? (
            <div className="py-20 text-center">
              <p className="text-base font-medium text-foreground">Ready when you are</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Choose {platform === 'windows' ? 'This PC' : 'This Mac'} or Cloud Sandbox per turn
                in the composer bar below.
              </p>
            </div>
          ) : (
            messages
              .filter((msg) => {
                if (msg.role === 'tool_result') return false
                if (msg.metadata && Boolean((msg.metadata as { synthetic?: unknown }).synthetic)) {
                  return false
                }
                const text = getTextContent(msg)
                return Boolean(text) || (isStreaming && msg.role === 'assistant')
              })
              .map((msg, idx) => {
                const text = getTextContent(msg)
                const isUser = msg.role === 'user'
                return (
                  <div
                    key={msg.id || `msg-${idx}`}
                    className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-lg px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap ${
                        isUser
                          ? 'bg-muted text-foreground'
                          : 'border border-border bg-card text-foreground'
                      }`}
                    >
                      {text || (isStreaming && !isUser ? '…' : '')}
                    </div>
                  </div>
                )
              })
          )}
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
        </div>
      </div>

      {/* Composer Command Bar */}
      <div className="shrink-0 border-t border-border bg-background px-6 py-3">
        <div className="mx-auto max-w-3xl rounded-lg border border-border bg-card p-2.5">
          <textarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder="Message CubePlex… (Enter to send, Shift+Enter for newline)"
            className="w-full resize-none bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />

          <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Per-turn execution sandbox selector */}
              <div className="inline-flex items-center rounded-md border border-border bg-muted/50 p-0.5 text-xs">
                <button
                  type="button"
                  disabled={!hasLocalDevice}
                  onClick={() => onChangeExecutionTarget('desktop_device')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors disabled:opacity-40 ${
                    executionTarget === 'desktop_device'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Laptop className="size-3" />
                  <span>{platform === 'windows' ? 'This PC' : 'This Mac'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onChangeExecutionTarget('cloud_sandbox')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors ${
                    executionTarget === 'cloud_sandbox'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Cloud className="size-3" />
                  <span>Cloud Sandbox</span>
                </button>
              </div>

              {/* Approval mode selector */}
              <div className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">
                <Shield className="size-3" />
                <select
                  aria-label="Approval mode"
                  value={approvalMode}
                  onChange={(e) => onChangeApprovalMode(e.target.value as ApprovalMode)}
                  className="bg-transparent text-xs text-foreground outline-none"
                >
                  <option value="ask">Ask</option>
                  <option value="trust_session">Trust session</option>
                  <option value="full_auto">Full auto</option>
                </select>
              </div>
            </div>

            {isStreaming ? (
              <button
                type="button"
                onClick={onStop}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-3 py-1 text-xs font-medium text-foreground hover:bg-muted/80"
              >
                <Square className="size-3 fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!draft.trim()}
                onClick={() => void submit()}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
              >
                <Send className="size-3" />
                <span>Send</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
