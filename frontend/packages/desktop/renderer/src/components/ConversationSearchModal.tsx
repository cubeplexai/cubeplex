import { useEffect, useRef, useState } from 'react'
import { Loader2, MessageSquare, Search, X } from 'lucide-react'
import { searchConversations, type ApiClient, type SearchResult } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import { t } from '../lib/i18n'

interface ConversationSearchModalProps {
  open: boolean
  onClose: () => void
  apiClient: ApiClient | null
  locale?: DesktopLocale
  onSelectConversation: (conversationId: string) => void
}

export function ConversationSearchModal({
  open,
  onClose,
  apiClient,
  locale = 'en',
  onSelectConversation,
}: ConversationSearchModalProps) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setResults([])
    setError(null)
    const t = window.setTimeout(() => inputRef.current?.focus(), 20)
    return () => window.clearTimeout(t)
  }, [open])

  useEffect(() => {
    if (!open || !apiClient) return
    const trimmed = query.trim()
    if (!trimmed) {
      setResults([])
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    const timer = window.setTimeout(() => {
      void searchConversations(apiClient, trimmed, 12)
        .then((res) => {
          if (!cancelled) setResults(res.results)
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Search failed')
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, query, apiClient])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 pt-20"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
            }}
            placeholder={t(locale, 'searchPlaceholder')}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {loading && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-2 text-xs">
          {error ? (
            <div className="px-3 py-4 text-center text-destructive">{error}</div>
          ) : !query.trim() ? (
            <div className="px-3 py-8 text-center text-muted-foreground">
              Type a keyword to search across your workspace conversations.
            </div>
          ) : !loading && results.length === 0 ? (
            <div className="px-3 py-8 text-center text-muted-foreground">
              No matching conversations found.
            </div>
          ) : (
            <div className="space-y-1">
              {results.map((r) => (
                <button
                  key={`${r.conversation_id}-${r.matched_message_seq ?? 'title'}`}
                  type="button"
                  onClick={() => {
                    onSelectConversation(r.conversation_id)
                    onClose()
                  }}
                  className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted"
                >
                  <MessageSquare className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">
                      {r.title || 'Untitled conversation'}
                    </div>
                    {r.snippet && (
                      <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {r.snippet}
                      </div>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
