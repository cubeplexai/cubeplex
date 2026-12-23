import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderKanban,
  FolderPlus,
  Laptop,
  Layers,
  Loader2,
  LogOut,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react'
import type { ApiClient, Conversation, MeResult, Topic, Workspace } from '@cubeplex/core'
import type { DesktopLocale, DesktopPlatform, DesktopTheme, ServerProfile } from '@shared/types'
import { isOrgAdmin, t } from '../lib/i18n'
import { buildSidebarEntries } from '../lib/sidebarList'
import { CubePlexMark } from './CubePlexMark'
import { UserAvatar } from './UserAvatar'

interface SidebarProps {
  collapsed: boolean
  onToggleCollapse: () => void
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  onSelectWorkspace: (wsId: string) => void
  topics: Topic[]
  topicConversations: Record<string, Conversation[]>
  loadingTopicIds: Record<string, boolean>
  conversations: Conversation[]
  loadingConversations: boolean
  activeConversationId: string | null
  onSelectConversation: (convId: string) => void
  onExpandTopic: (topicId: string) => void
  onNewChat: () => void
  onNewTopicChat: (topicId: string) => void
  onCreateTopic?: (title: string) => Promise<void>
  onRenameConversation?: (convId: string, title: string) => Promise<void>
  onTogglePinConversation?: (convId: string, isPinned: boolean) => Promise<void>
  onDeleteConversation?: (convId: string) => Promise<void>
  onRenameTopic?: (topicId: string, title: string) => Promise<void>
  onTogglePinTopic?: (topicId: string, isPinned: boolean) => Promise<void>
  onDeleteTopic?: (topicId: string) => Promise<void>
  onOpenSearch?: () => void
  streamingConversationId?: string | null
  unreadConversationIds?: Record<string, true>
  onOpenArtifacts: () => void
  user: MeResult | null
  activeProfile: ServerProfile
  apiClient?: ApiClient | null
  locale?: DesktopLocale
  platform?: DesktopPlatform
  theme: DesktopTheme
  onChangeTheme: (theme: DesktopTheme) => void
  onOpenSettings: () => void
  onOpenExternal: (path: string) => void
  onSignOut: () => void
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  topics,
  topicConversations,
  loadingTopicIds,
  conversations,
  loadingConversations,
  activeConversationId,
  onSelectConversation,
  onExpandTopic,
  onNewChat,
  onNewTopicChat,
  onCreateTopic,
  onRenameConversation,
  onTogglePinConversation,
  onDeleteConversation,
  onRenameTopic,
  onTogglePinTopic,
  onDeleteTopic,
  onOpenSearch,
  streamingConversationId,
  unreadConversationIds = {},
  onOpenArtifacts,
  user,
  activeProfile,
  apiClient,
  locale = 'en',
  platform = 'macos',
  theme,
  onChangeTheme,
  onOpenSettings,
  onOpenExternal,
  onSignOut,
}: SidebarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({})
  const [menuTarget, setMenuTarget] = useState<string | null>(null)
  const [editingTarget, setEditingTarget] = useState<{
    kind: 'conv' | 'topic'
    id: string
    value: string
  } | null>(null)
  const [creatingTopic, setCreatingTopic] = useState(false)
  const [newTopicTitle, setNewTopicTitle] = useState('')
  const sidebarRef = useRef<HTMLElement>(null)
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0]
  const showAdminPanel = isOrgAdmin(user, activeWs?.org_id)

  useEffect(() => {
    if (!menuTarget && !popoverOpen) return
    const onDocClick = (e: MouseEvent) => {
      if (sidebarRef.current && !sidebarRef.current.contains(e.target as Node)) {
        setMenuTarget(null)
        setPopoverOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuTarget(null)
        setPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuTarget, popoverOpen])

  const entries = useMemo(
    () => buildSidebarEntries(topics, conversations, topicConversations),
    [topics, conversations, topicConversations],
  )

  // Auto-expand the topic containing the currently selected conversation.
  useEffect(() => {
    if (!activeConversationId) return
    const ownerTopic = entries.find(
      (entry) =>
        entry.kind === 'topic' &&
        entry.conversations.some((conv) => conv.id === activeConversationId),
    )
    if (ownerTopic && ownerTopic.kind === 'topic') {
      const topicId = ownerTopic.topic.id
      setExpandedTopics((prev) => (prev[topicId] ? prev : { ...prev, [topicId]: true }))
    }
  }, [activeConversationId, entries])

  const toggleTopic = (topicId: string) => {
    setExpandedTopics((prev) => {
      const nextOpen = !prev[topicId]
      if (nextOpen) {
        onExpandTopic(topicId)
      }
      return { ...prev, [topicId]: nextOpen }
    })
  }

  if (collapsed) {
    return (
      <aside className="flex w-12 shrink-0 flex-col items-center border-r border-border bg-sidebar py-2">
        <div className="drag-region h-7 w-full" />
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-label="Expand sidebar"
          className="no-drag grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <PanelLeftOpen className="size-4" />
        </button>
        <button
          type="button"
          onClick={onNewChat}
          aria-label="New chat"
          className="mt-2 grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Plus className="size-4" />
        </button>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="Settings"
          className="grid size-8 place-items-center rounded-full"
        >
          <UserAvatar
            src={user?.avatar_url}
            seed={user?.avatar_seed}
            userId={user?.id}
            name={user?.display_name || user?.email}
            style={user?.avatar_style}
            size="default"
            baseUrl={activeProfile.baseUrl}
            apiClient={apiClient}
          />
        </button>
      </aside>
    )
  }

  return (
    <aside
      ref={sidebarRef}
      className="flex w-[268px] shrink-0 flex-col border-r border-border bg-sidebar"
    >
      {/* Top macOS traffic-light safe drag strip */}
      <div className="drag-region flex h-11 items-center justify-between px-3 pl-20">
        <div className="flex min-w-0 items-center gap-1.5">
          <CubePlexMark className="size-4 shrink-0 text-foreground" />
          <span className="truncate text-xs font-semibold tracking-tight text-foreground">
            CubePlex
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-label="Collapse sidebar"
          className="no-drag grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <PanelLeftClose className="size-4" />
        </button>
      </div>

      {/* Workspace selector */}
      <div className="px-2.5 pb-2">
        <div className="relative">
          <select
            aria-label="Workspace"
            value={activeWs?.id ?? ''}
            onChange={(e) => onSelectWorkspace(e.target.value)}
            className="w-full appearance-none rounded-md border border-border bg-background py-1.5 pl-2.5 pr-7 text-xs font-medium text-foreground outline-none focus:border-primary"
          >
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        </div>
      </div>

      {/* Primary actions aligned with Web Sidebar */}
      <div className="space-y-0.5 px-2">
        <button
          type="button"
          onClick={onNewChat}
          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
        >
          <span className="flex items-center gap-2">
            <Plus className="size-3.5 text-muted-foreground" />
            <span>{t(locale, 'newChat')}</span>
          </span>
          <span className="font-mono text-[10px] font-normal text-muted-foreground opacity-70">
            {platform === 'windows' ? 'Ctrl+N' : '⌘N'}
          </span>
        </button>
        {onOpenSearch && (
          <button
            type="button"
            onClick={onOpenSearch}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <span className="flex items-center gap-2">
              <Search className="size-3.5" />
              <span>{t(locale, 'search')}</span>
            </span>
            <span className="font-mono text-[10px] opacity-70">
              {platform === 'windows' ? 'Ctrl+K' : '⌘K'}
            </span>
          </button>
        )}
        {onCreateTopic && (
          <button
            type="button"
            onClick={() => {
              setCreatingTopic(true)
              setNewTopicTitle('')
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <FolderPlus className="size-3.5" />
            <span>{t(locale, 'newTopic')}</span>
          </button>
        )}
        {creatingTopic && onCreateTopic && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const trimmed = newTopicTitle.trim()
              if (!trimmed) return
              setCreatingTopic(false)
              setNewTopicTitle('')
              void onCreateTopic(trimmed)
            }}
            className="flex items-center gap-1 px-1 py-1"
          >
            <input
              type="text"
              autoFocus
              value={newTopicTitle}
              onChange={(e) => setNewTopicTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setCreatingTopic(false)
              }}
              placeholder="Topic name…"
              className="min-w-0 flex-1 rounded border border-primary bg-background px-2 py-1 text-xs text-foreground outline-none"
            />
            <button
              type="submit"
              aria-label="Create topic"
              className="grid size-6 shrink-0 place-items-center rounded bg-primary text-primary-foreground"
            >
              <Check className="size-3" />
            </button>
            <button
              type="button"
              onClick={() => setCreatingTopic(false)}
              aria-label="Cancel"
              className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted"
            >
              <X className="size-3" />
            </button>
          </form>
        )}
        <button
          type="button"
          onClick={onOpenArtifacts}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <FolderKanban className="size-3.5" />
          <span>{t(locale, 'artifacts')}</span>
        </button>
        {activeWs && (
          <button
            type="button"
            onClick={() => onOpenExternal(`/w/${activeWs.id}/skills`)}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <span className="flex items-center gap-2">
              <Laptop className="size-3.5" />
              <span>{t(locale, 'workspaceTools')}</span>
            </span>
            <ExternalLink className="size-3" />
          </button>
        )}
      </div>

      {/* Unified RECENT CHATS with Topics separated from standalone conversations */}
      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-4 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          <span>{t(locale, 'recentChats')}</span>
          {loadingConversations && <Loader2 className="size-3 animate-spin" />}
        </div>
        <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
          {loadingConversations && entries.length === 0 ? (
            <div className="space-y-1.5 px-2 py-1">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-7 animate-pulse rounded-md bg-muted/70" />
              ))}
            </div>
          ) : entries.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-muted-foreground">
              {t(locale, 'noConversations')}
            </p>
          ) : (
            entries.map((entry) => {
              if (entry.kind === 'topic') {
                const { topic, conversations: childConvs } = entry
                const isExpanded = Boolean(expandedTopics[topic.id])
                const isLoadingTopic = Boolean(loadingTopicIds[topic.id])
                const hasActiveChild = childConvs.some((c) => c.id === activeConversationId)

                const isEditingTopic =
                  editingTarget?.kind === 'topic' && editingTarget.id === topic.id
                const topicMenuKey = `topic:${topic.id}`
                const topicMenuOpen = menuTarget === topicMenuKey

                return (
                  <div key={`t-${topic.id}`} className="relative space-y-0.5">
                    <div
                      className={`group flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors ${
                        hasActiveChild && !isExpanded
                          ? 'bg-muted font-medium text-foreground'
                          : 'text-foreground/90 hover:bg-muted/60'
                      }`}
                    >
                      {isEditingTopic ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            const val = editingTarget.value.trim()
                            setEditingTarget(null)
                            if (val && onRenameTopic) void onRenameTopic(topic.id, val)
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={editingTarget.value}
                            onChange={(e) =>
                              setEditingTarget({ ...editingTarget, value: e.target.value })
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setEditingTarget(null)
                            }}
                            className="min-w-0 flex-1 rounded border border-primary bg-background px-1.5 py-0.5 text-xs text-foreground outline-none"
                          />
                          <button
                            type="submit"
                            aria-label="Save topic title"
                            className="rounded p-0.5 text-primary hover:bg-background"
                          >
                            <Check className="size-3" />
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => toggleTopic(topic.id)}
                          aria-expanded={isExpanded}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          {isExpanded ? (
                            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <Layers className="size-3.5 shrink-0 text-primary" />
                          <span className="truncate font-medium">
                            {topic.title || t(locale, 'untitledTopic')}
                          </span>
                        </button>
                      )}
                      <div className="flex shrink-0 items-center gap-0.5">
                        {topic.is_pinned && (
                          <Pin className="size-3 text-muted-foreground" aria-label="Pinned" />
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setExpandedTopics((prev) => ({ ...prev, [topic.id]: true }))
                            onNewTopicChat(topic.id)
                          }}
                          aria-label={`New chat in ${topic.title || 'topic'}`}
                          title="New chat in topic"
                          className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100"
                        >
                          <Plus className="size-3" />
                        </button>
                        {(onRenameTopic || onTogglePinTopic || onDeleteTopic) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setMenuTarget(topicMenuOpen ? null : topicMenuKey)
                            }}
                            aria-label="Topic actions"
                            className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100"
                          >
                            <MoreHorizontal className="size-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {topicMenuOpen && (
                      <div className="absolute right-2 top-8 z-30 w-36 rounded-md border border-border bg-card p-1 text-xs shadow-lg">
                        {onRenameTopic && (
                          <button
                            type="button"
                            onClick={() => {
                              setMenuTarget(null)
                              setEditingTarget({
                                kind: 'topic',
                                id: topic.id,
                                value: topic.title || '',
                              })
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                          >
                            <Pencil className="size-3" />
                            <span>{t(locale, 'rename')}</span>
                          </button>
                        )}
                        {onTogglePinTopic && (
                          <button
                            type="button"
                            onClick={() => {
                              setMenuTarget(null)
                              void onTogglePinTopic(topic.id, !topic.is_pinned)
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                          >
                            {topic.is_pinned ? (
                              <PinOff className="size-3" />
                            ) : (
                              <Pin className="size-3" />
                            )}
                            <span>{topic.is_pinned ? t(locale, 'unpin') : t(locale, 'pin')}</span>
                          </button>
                        )}
                        {onDeleteTopic && (
                          <button
                            type="button"
                            onClick={() => {
                              setMenuTarget(null)
                              void onDeleteTopic(topic.id)
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-destructive hover:bg-muted"
                          >
                            <Trash2 className="size-3" />
                            <span>{t(locale, 'archive')}</span>
                          </button>
                        )}
                      </div>
                    )}

                    {isExpanded && (
                      <div className="ml-3.5 space-y-0.5 border-l border-border/70 pl-2">
                        {isLoadingTopic && childConvs.length === 0 ? (
                          <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-muted-foreground">
                            <Loader2 className="size-3 animate-spin" />
                            <span>Loading chats…</span>
                          </div>
                        ) : childConvs.length === 0 ? (
                          <div className="px-2 py-1 text-[11px] text-muted-foreground">
                            No chats in this topic
                          </div>
                        ) : (
                          childConvs.map((conv) => {
                            const active = conv.id === activeConversationId
                            const childRunning = streamingConversationId === conv.id
                            const childUnread = Boolean(unreadConversationIds[conv.id]) && !active
                            const childEditing =
                              editingTarget?.kind === 'conv' && editingTarget.id === conv.id
                            const childMenuKey = `conv:${conv.id}`
                            const childMenuOpen = menuTarget === childMenuKey
                            return (
                              <div key={`c-${conv.id}`} className="group/child relative">
                                {childEditing ? (
                                  <form
                                    onSubmit={(e) => {
                                      e.preventDefault()
                                      const val = editingTarget.value.trim()
                                      setEditingTarget(null)
                                      if (val && onRenameConversation) {
                                        void onRenameConversation(conv.id, val)
                                      }
                                    }}
                                    className="flex items-center gap-1 px-1.5 py-0.5"
                                  >
                                    <input
                                      type="text"
                                      autoFocus
                                      value={editingTarget.value}
                                      onChange={(e) =>
                                        setEditingTarget({
                                          ...editingTarget,
                                          value: e.target.value,
                                        })
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === 'Escape') setEditingTarget(null)
                                      }}
                                      className="min-w-0 flex-1 rounded border border-primary bg-background px-1.5 py-0.5 text-xs text-foreground outline-none"
                                    />
                                    <button
                                      type="submit"
                                      aria-label="Save title"
                                      className="rounded p-0.5 text-primary hover:bg-muted"
                                    >
                                      <Check className="size-3" />
                                    </button>
                                  </form>
                                ) : (
                                  <div
                                    className={`flex w-full items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${
                                      active
                                        ? 'bg-muted font-medium text-foreground'
                                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                                    }`}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => onSelectConversation(conv.id)}
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      {childRunning ? (
                                        <Loader2 className="size-3 shrink-0 animate-spin text-primary" />
                                      ) : (
                                        <MessageSquare className="size-3 shrink-0 opacity-75" />
                                      )}
                                      <span className="min-w-0 flex-1 truncate">
                                        {conv.title || t(locale, 'newConversation')}
                                      </span>
                                    </button>
                                    {childUnread && (
                                      <span
                                        className="size-2 shrink-0 rounded-full bg-primary"
                                        aria-label="Unread"
                                      />
                                    )}
                                    {conv.is_pinned && (
                                      <Pin
                                        className="size-2.5 shrink-0 text-muted-foreground"
                                        aria-label="Pinned"
                                      />
                                    )}
                                    {(onRenameConversation ||
                                      onTogglePinConversation ||
                                      onDeleteConversation) && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          setMenuTarget(childMenuOpen ? null : childMenuKey)
                                        }}
                                        aria-label="Conversation actions"
                                        className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover/child:opacity-100"
                                      >
                                        <MoreHorizontal className="size-3" />
                                      </button>
                                    )}
                                  </div>
                                )}
                                {childMenuOpen && (
                                  <div className="absolute right-1 top-7 z-30 w-36 rounded-md border border-border bg-card p-1 text-xs shadow-lg">
                                    {onRenameConversation && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setMenuTarget(null)
                                          setEditingTarget({
                                            kind: 'conv',
                                            id: conv.id,
                                            value: conv.title || '',
                                          })
                                        }}
                                        className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                                      >
                                        <Pencil className="size-3" />
                                        <span>{t(locale, 'rename')}</span>
                                      </button>
                                    )}
                                    {onTogglePinConversation && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setMenuTarget(null)
                                          void onTogglePinConversation(conv.id, !conv.is_pinned)
                                        }}
                                        className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                                      >
                                        {conv.is_pinned ? (
                                          <PinOff className="size-3" />
                                        ) : (
                                          <Pin className="size-3" />
                                        )}
                                        <span>
                                          {conv.is_pinned ? t(locale, 'unpin') : t(locale, 'pin')}
                                        </span>
                                      </button>
                                    )}
                                    {onDeleteConversation && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setMenuTarget(null)
                                          void onDeleteConversation(conv.id)
                                        }}
                                        className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-destructive hover:bg-muted"
                                      >
                                        <Trash2 className="size-3" />
                                        <span>{t(locale, 'delete')}</span>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })
                        )}
                      </div>
                    )}
                  </div>
                )
              }

              const conv = entry.conversation
              const active = conv.id === activeConversationId
              const isGroup = entry.kind === 'group-chat'
              const isRunning = streamingConversationId === conv.id
              const isUnread = Boolean(unreadConversationIds[conv.id]) && !active
              const isEditingConv = editingTarget?.kind === 'conv' && editingTarget.id === conv.id
              const convMenuKey = `conv:${conv.id}`
              const convMenuOpen = menuTarget === convMenuKey

              return (
                <div key={`${isGroup ? 'g' : 'c'}-${conv.id}`} className="group relative">
                  {isEditingConv ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        const val = editingTarget.value.trim()
                        setEditingTarget(null)
                        if (val && onRenameConversation) void onRenameConversation(conv.id, val)
                      }}
                      className="flex items-center gap-1 px-2 py-1"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={editingTarget.value}
                        onChange={(e) =>
                          setEditingTarget({ ...editingTarget, value: e.target.value })
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingTarget(null)
                        }}
                        className="min-w-0 flex-1 rounded border border-primary bg-background px-1.5 py-0.5 text-xs text-foreground outline-none"
                      />
                      <button
                        type="submit"
                        aria-label="Save title"
                        className="rounded p-0.5 text-primary hover:bg-muted"
                      >
                        <Check className="size-3" />
                      </button>
                    </form>
                  ) : (
                    <div
                      className={`flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-xs transition-colors ${
                        active
                          ? 'bg-muted font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectConversation(conv.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        {isRunning ? (
                          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
                        ) : isGroup ? (
                          <Users className="size-3.5 shrink-0 text-primary/80" />
                        ) : (
                          <MessageSquare className="size-3.5 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 truncate">
                          {conv.title || t(locale, 'newConversation')}
                        </span>
                      </button>
                      {isUnread && (
                        <span
                          className="size-2 shrink-0 rounded-full bg-primary"
                          aria-label="Unread"
                        />
                      )}
                      {conv.is_pinned && (
                        <Pin
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-label="Pinned"
                        />
                      )}
                      {(onRenameConversation ||
                        onTogglePinConversation ||
                        onDeleteConversation) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setMenuTarget(convMenuOpen ? null : convMenuKey)
                          }}
                          aria-label="Conversation actions"
                          className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100"
                        >
                          <MoreHorizontal className="size-3" />
                        </button>
                      )}
                    </div>
                  )}

                  {convMenuOpen && (
                    <div className="absolute right-2 top-8 z-30 w-36 rounded-md border border-border bg-card p-1 text-xs shadow-lg">
                      {onRenameConversation && (
                        <button
                          type="button"
                          onClick={() => {
                            setMenuTarget(null)
                            setEditingTarget({
                              kind: 'conv',
                              id: conv.id,
                              value: conv.title || '',
                            })
                          }}
                          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                        >
                          <Pencil className="size-3" />
                          <span>{t(locale, 'rename')}</span>
                        </button>
                      )}
                      {onTogglePinConversation && (
                        <button
                          type="button"
                          onClick={() => {
                            setMenuTarget(null)
                            void onTogglePinConversation(conv.id, !conv.is_pinned)
                          }}
                          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                        >
                          {conv.is_pinned ? (
                            <PinOff className="size-3" />
                          ) : (
                            <Pin className="size-3" />
                          )}
                          <span>{conv.is_pinned ? t(locale, 'unpin') : t(locale, 'pin')}</span>
                        </button>
                      )}
                      {onDeleteConversation && (
                        <button
                          type="button"
                          onClick={() => {
                            setMenuTarget(null)
                            void onDeleteConversation(conv.id)
                          }}
                          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-destructive hover:bg-muted"
                        >
                          <Trash2 className="size-3" />
                          <span>{t(locale, 'delete')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* Bottom AvatarPopover aligned with Web AvatarPopover.tsx */}
      <div className="relative border-t border-border p-2">
        {popoverOpen && (
          <div className="absolute bottom-14 left-2 right-2 z-30 space-y-1 rounded-lg border border-border bg-card p-1.5 text-xs shadow-lg">
            <div className="border-b border-border px-2 py-1.5">
              <div className="truncate font-medium text-foreground">
                {user?.display_name || user?.email || 'Signed in'}
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {activeProfile.label}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setPopoverOpen(false)
                onOpenSettings()
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-foreground hover:bg-muted"
            >
              <Settings className="size-3.5 text-muted-foreground" />
              <span>{t(locale, 'desktopSettings')}</span>
            </button>
            {showAdminPanel && (
              <button
                type="button"
                onClick={() => {
                  setPopoverOpen(false)
                  onOpenExternal('/admin')
                }}
                className="flex w-full items-center justify-between rounded px-2 py-1.5 text-foreground hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <User className="size-3.5 text-muted-foreground" />
                  <span>{t(locale, 'adminPanel')}</span>
                </span>
                <ExternalLink className="size-3 text-muted-foreground" />
              </button>
            )}
            {(() => {
              const effectiveDark =
                theme === 'dark' ||
                (theme === 'system' &&
                  typeof window !== 'undefined' &&
                  window.matchMedia('(prefers-color-scheme: dark)').matches)
              return (
                <button
                  type="button"
                  onClick={() => onChangeTheme(effectiveDark ? 'light' : 'dark')}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-foreground hover:bg-muted"
                >
                  {effectiveDark ? (
                    <Sun className="size-3.5 text-muted-foreground" />
                  ) : (
                    <Moon className="size-3.5 text-muted-foreground" />
                  )}
                  <span>{effectiveDark ? t(locale, 'lightTheme') : t(locale, 'darkTheme')}</span>
                </button>
              )
            })()}
            <div className="border-t border-border pt-1">
              <button
                type="button"
                onClick={() => {
                  setPopoverOpen(false)
                  onSignOut()
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-destructive hover:bg-muted"
              >
                <LogOut className="size-3.5" />
                <span>{t(locale, 'signOut')}</span>
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => setPopoverOpen((v) => !v)}
          className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
        >
          <UserAvatar
            src={user?.avatar_url}
            seed={user?.avatar_seed}
            userId={user?.id}
            name={user?.display_name || user?.email}
            style={user?.avatar_style}
            size="md"
            baseUrl={activeProfile.baseUrl}
            apiClient={apiClient}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-foreground">
              {user?.display_name || user?.email || 'Account'}
            </div>
            <div className="truncate text-[11px] text-muted-foreground">{activeProfile.label}</div>
          </div>
        </button>
      </div>
    </aside>
  )
}
