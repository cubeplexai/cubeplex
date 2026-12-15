import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Link2, Loader2, Share2, Users, X } from 'lucide-react'
import {
  createShare,
  listConversationParticipants,
  listConversationShares,
  revokeShare,
  type ApiClient,
  type ConversationParticipant,
  type ConversationShare,
  type ShareScope,
} from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import { UserAvatar } from './UserAvatar'

const SCOPE_OPTIONS: ShareScope[] = ['public', 'org', 'workspace']

const COPY = {
  en: {
    membersLabel: (count: number) => `${count} members`,
    membersTitle: (count: number) => `Members (${count})`,
    participantTag: 'Participant',
    noMembers: 'No members found.',
    shareTitle: 'Share conversation',
    shareSubtitle: 'Create a read-only link for this conversation.',
    noShares: 'No share links yet.',
    loadingShares: 'Loading share links…',
    createShare: 'Create share link',
    creating: 'Creating…',
    copyLink: 'Copy link',
    copied: 'Copied',
    revoke: 'Revoke',
    revoking: 'Revoking…',
    revoked: 'Revoked',
    close: 'Close',
    scopeLabels: {
      public: 'Public',
      org: 'Organization',
      workspace: 'Workspace',
    } as Record<ShareScope, string>,
    loadError: 'Failed to load share links.',
    createError: 'Failed to create share link.',
    revokeError: 'Failed to revoke share link.',
  },
  zh: {
    membersLabel: (count: number) => `${count} 位成员`,
    membersTitle: (count: number) => `成员 (${count})`,
    participantTag: '成员',
    noMembers: '暂无成员。',
    shareTitle: '分享对话',
    shareSubtitle: '为当前对话创建只读分享链接。',
    noShares: '暂无分享链接。',
    loadingShares: '正在加载分享链接…',
    createShare: '创建分享链接',
    creating: '创建中…',
    copyLink: '复制链接',
    copied: '已复制',
    revoke: '撤销',
    revoking: '撤销中…',
    revoked: '已撤销',
    close: '关闭',
    scopeLabels: {
      public: '公开',
      org: '组织内',
      workspace: '工作区内',
    } as Record<ShareScope, string>,
    loadError: '加载分享链接失败。',
    createError: '创建分享链接失败。',
    revokeError: '撤销分享链接失败。',
  },
} as const

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  document.body.removeChild(ta)
}

function buildShareUrl(shareUrl: string, baseUrl?: string | null): string {
  if (/^https?:\/\//i.test(shareUrl)) return shareUrl
  const normalizedBase = (baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!normalizedBase) return shareUrl
  const normalizedPath = shareUrl.startsWith('/') ? shareUrl : `/${shareUrl}`
  return `${normalizedBase}${normalizedPath}`
}

function formatShareTimestamp(iso: string, locale: DesktopLocale): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

export interface DesktopSenderBadgeProps {
  displayName?: string | null
  userId?: string | null
  participant?: ConversationParticipant | null
  avatarUrl?: string | null
  avatarSeed?: string | null
  avatarStyle?: string | null
  baseUrl?: string | null
  apiClient?: ApiClient | null
  locale?: DesktopLocale
  className?: string
}

export function DesktopSenderBadge({
  displayName,
  userId,
  participant,
  avatarUrl,
  avatarSeed,
  avatarStyle,
  baseUrl,
  apiClient,
  className = '',
}: DesktopSenderBadgeProps) {
  const name = displayName?.trim()
  if (!name) return null

  return (
    <div
      data-testid="desktop-sender-badge"
      className={`mb-1 flex items-center justify-end gap-1.5 ${className}`.trim()}
    >
      <span className="max-w-[60%] truncate text-xs text-muted-foreground">{name}</span>
      <UserAvatar
        src={avatarUrl ?? participant?.avatar_url}
        seed={avatarSeed ?? participant?.avatar_seed ?? userId}
        style={avatarStyle ?? participant?.avatar_style}
        name={name}
        userId={userId}
        size="sm"
        baseUrl={baseUrl}
        apiClient={apiClient}
        className="size-5"
      />
    </div>
  )
}

export interface DesktopMemberStripProps {
  conversationId: string | null
  apiClient?: ApiClient | null
  participants?: ConversationParticipant[]
  onParticipantsLoaded?: (participants: ConversationParticipant[]) => void
  baseUrl?: string | null
  locale?: DesktopLocale
  className?: string
}

export function DesktopMemberStrip({
  conversationId,
  apiClient,
  participants: externalParticipants,
  onParticipantsLoaded,
  baseUrl,
  locale = 'en',
  className = '',
}: DesktopMemberStripProps) {
  const copy = COPY[locale] ?? COPY.en
  const [open, setOpen] = useState(false)
  const [fetchedParticipants, setFetchedParticipants] = useState<ConversationParticipant[]>([])
  const containerRef = useRef<HTMLDivElement>(null)
  const onParticipantsLoadedRef = useRef(onParticipantsLoaded)
  useEffect(() => {
    onParticipantsLoadedRef.current = onParticipantsLoaded
  }, [onParticipantsLoaded])

  useEffect(() => {
    if (externalParticipants !== undefined) return
    if (!conversationId || !apiClient) {
      setFetchedParticipants([])
      onParticipantsLoadedRef.current?.([])
      return
    }
    let cancelled = false
    void listConversationParticipants(apiClient, conversationId)
      .then((res) => {
        if (!cancelled) {
          const items = res.items ?? []
          setFetchedParticipants(items)
          onParticipantsLoadedRef.current?.(items)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedParticipants([])
          onParticipantsLoadedRef.current?.([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, conversationId, externalParticipants])

  useEffect(() => {
    if (!open) return
    const handleMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const participants = externalParticipants ?? fetchedParticipants

  const ordered = useMemo(
    () =>
      [...participants].sort((a, b) => {
        const an = (a.display_name || a.email || a.user_id).toLowerCase()
        const bn = (b.display_name || b.email || b.user_id).toLowerCase()
        return an.localeCompare(bn)
      }),
    [participants],
  )

  if (participants.length === 0) return null

  const previewAvatars = ordered.slice(0, 3)

  return (
    <div ref={containerRef} className={`relative ${className}`.trim()}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={copy.membersLabel(participants.length)}
        title={copy.membersLabel(participants.length)}
        data-testid="desktop-member-strip"
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <span className="flex items-center -space-x-1.5">
          {previewAvatars.map((p) => (
            <UserAvatar
              key={p.id}
              src={p.avatar_url}
              seed={p.avatar_seed ?? p.user_id}
              style={p.avatar_style}
              name={p.display_name || p.email || p.user_id}
              userId={p.user_id}
              size="sm"
              baseUrl={baseUrl}
              apiClient={apiClient}
              className="size-5 ring-1 ring-background"
            />
          ))}
        </span>
        <Users className="size-3 shrink-0 opacity-70" aria-hidden />
        <span className="font-medium tabular-nums">{participants.length}</span>
      </button>

      {open && (
        <div
          data-testid="desktop-member-popover"
          className="absolute left-0 top-full z-40 mt-1.5 w-64 rounded-lg border border-border bg-popover p-3 shadow-lg"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">
              {copy.membersTitle(participants.length)}
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label={copy.close}
              className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
          {ordered.length === 0 ? (
            <div className="py-3 text-center text-xs text-muted-foreground">{copy.noMembers}</div>
          ) : (
            <ul className="max-h-64 space-y-0.5 overflow-y-auto">
              {ordered.map((p) => {
                const name = p.display_name || p.email || p.user_id
                return (
                  <li
                    key={p.id}
                    className="flex items-center gap-2 rounded-md px-1.5 py-1.5 text-xs hover:bg-accent/40"
                  >
                    <UserAvatar
                      src={p.avatar_url}
                      seed={p.avatar_seed ?? p.user_id}
                      style={p.avatar_style}
                      name={name}
                      userId={p.user_id}
                      size="sm"
                      baseUrl={baseUrl}
                      apiClient={apiClient}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">{name}</div>
                      {p.email && p.display_name && p.email !== p.display_name && (
                        <div className="truncate text-[10px] text-muted-foreground">{p.email}</div>
                      )}
                    </div>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {copy.participantTag}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

export interface DesktopShareModalProps {
  open: boolean
  onClose: () => void
  conversationId: string | null
  conversationTitle?: string | null
  apiClient: ApiClient | null
  baseUrl?: string | null
  locale?: DesktopLocale
}

export function DesktopShareModal({
  open,
  onClose,
  conversationId,
  conversationTitle,
  apiClient,
  baseUrl,
  locale = 'en',
}: DesktopShareModalProps) {
  const copy = COPY[locale] ?? COPY.en
  const [shares, setShares] = useState<ConversationShare[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [scope, setScope] = useState<ShareScope>('public')
  const [error, setError] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => clearCopyTimer()
  }, [clearCopyTimer])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!open || !apiClient || !conversationId) {
      setShares([])
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void listConversationShares(apiClient, conversationId)
      .then((data) => {
        if (!cancelled) setShares(data)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : copy.loadError)
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, apiClient, conversationId, copy.loadError])

  const markCopied = useCallback(
    (id: string) => {
      clearCopyTimer()
      setCopiedId(id)
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId(null)
        copyTimerRef.current = null
      }, 2000)
    },
    [clearCopyTimer],
  )

  const handleCopy = useCallback(
    async (share: ConversationShare) => {
      try {
        const fullUrl = buildShareUrl(share.url, baseUrl)
        await copyTextToClipboard(fullUrl)
        markCopied(share.id)
      } catch {
        // Ignore clipboard errors; the URL remains visible for manual copy.
      }
    },
    [baseUrl, markCopied],
  )

  const handleCreate = useCallback(async () => {
    if (!apiClient || !conversationId) return
    setCreating(true)
    setError(null)
    try {
      const created = await createShare(apiClient, conversationId, scope)
      setShares((prev) => [created, ...prev])
      try {
        const fullUrl = buildShareUrl(created.url, baseUrl)
        await copyTextToClipboard(fullUrl)
        markCopied(created.id)
      } catch {
        // Share was created; ignore clipboard permission failures.
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : copy.createError)
    } finally {
      setCreating(false)
    }
  }, [apiClient, conversationId, scope, baseUrl, markCopied, copy.createError])

  const handleRevoke = useCallback(
    async (shareId: string) => {
      if (!apiClient) return
      setRevokingId(shareId)
      setError(null)
      try {
        const updated = await revokeShare(apiClient, shareId)
        setShares((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : copy.revokeError)
      } finally {
        setRevokingId(null)
      }
    },
    [apiClient, copy.revokeError],
  )

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={copy.shareTitle}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Share2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <h2 className="truncate text-sm font-semibold text-foreground">{copy.shareTitle}</h2>
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {conversationTitle?.trim() || copy.shareSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.close}
            className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>{copy.loadingShares}</span>
            </div>
          ) : shares.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
              {copy.noShares}
            </div>
          ) : (
            <ul className="max-h-56 space-y-2 overflow-y-auto">
              {shares.map((share) => {
                const fullUrl = buildShareUrl(share.url, baseUrl)
                const isCopied = copiedId === share.id
                const isRevoking = revokingId === share.id
                return (
                  <li
                    key={share.id}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                      share.is_active
                        ? 'border-border bg-background'
                        : 'border-border/50 bg-muted/30 opacity-60'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <Link2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate text-xs font-medium text-foreground">
                          {formatShareTimestamp(share.created_at, locale)}
                        </span>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {copy.scopeLabels[share.scope] ?? share.scope}
                        </span>
                      </div>
                      <div
                        className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground"
                        title={fullUrl}
                      >
                        {fullUrl}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {share.is_active ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleCopy(share)}
                            title={isCopied ? copy.copied : copy.copyLink}
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-foreground transition-colors hover:bg-muted"
                          >
                            {isCopied ? (
                              <>
                                <Check className="size-3 text-emerald-500" />
                                <span>{copy.copied}</span>
                              </>
                            ) : (
                              <>
                                <Copy className="size-3" />
                                <span>{copy.copyLink}</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={isRevoking}
                            onClick={() => void handleRevoke(share.id)}
                            className="rounded-md px-2 py-1 text-[11px] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                          >
                            {isRevoking ? copy.revoking : copy.revoke}
                          </button>
                        </>
                      ) : (
                        <span className="px-1.5 text-[10px] text-muted-foreground">
                          {copy.revoked}
                        </span>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}

          <div className="flex items-center gap-2 pt-1">
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value as ShareScope)}
              aria-label="Share scope"
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {SCOPE_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {copy.scopeLabels[opt]}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={creating || !apiClient || !conversationId}
              className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {creating && <Loader2 className="size-3.5 animate-spin" />}
              <span>{creating ? copy.creating : copy.createShare}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
