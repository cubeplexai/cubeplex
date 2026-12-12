import { useState } from 'react'
import {
  ChevronDown,
  ExternalLink,
  FolderKanban,
  Laptop,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Sun,
  User,
} from 'lucide-react'
import type { Conversation, MeResult, Workspace } from '@cubeplex/core'
import type { DesktopTheme, ServerProfile } from '@shared/types'

interface SidebarProps {
  collapsed: boolean
  onToggleCollapse: () => void
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  onSelectWorkspace: (wsId: string) => void
  conversations: Conversation[]
  activeConversationId: string | null
  onSelectConversation: (convId: string) => void
  onNewChat: () => void
  onOpenArtifacts: () => void
  user: MeResult | null
  activeProfile: ServerProfile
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
  conversations,
  activeConversationId,
  onSelectConversation,
  onNewChat,
  onOpenArtifacts,
  user,
  activeProfile,
  theme,
  onChangeTheme,
  onOpenSettings,
  onOpenExternal,
  onSignOut,
}: SidebarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0]
  const initials = (user?.display_name || user?.email || 'U').slice(0, 2).toUpperCase()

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
          className="grid size-8 place-items-center rounded-full border border-border bg-muted text-xs font-medium text-foreground"
        >
          {initials}
        </button>
      </aside>
    )
  }

  return (
    <aside className="flex w-[268px] shrink-0 flex-col border-r border-border bg-sidebar">
      {/* Top macOS traffic-light safe drag strip */}
      <div className="drag-region flex h-11 items-center justify-between px-3 pl-20">
        <span className="truncate text-xs font-semibold tracking-tight text-foreground">
          CubePlex
        </span>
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
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
        >
          <Plus className="size-3.5 text-muted-foreground" />
          <span>New Chat</span>
        </button>
        <button
          type="button"
          onClick={onOpenArtifacts}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <FolderKanban className="size-3.5" />
          <span>Artifacts</span>
        </button>
        {activeWs && (
          <button
            type="button"
            onClick={() => onOpenExternal(`/w/${activeWs.id}/skills`)}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <span className="flex items-center gap-2">
              <Laptop className="size-3.5" />
              <span>Workspace Tools</span>
            </span>
            <ExternalLink className="size-3" />
          </button>
        )}
      </div>

      {/* Unified RECENT CHATS (no Local vs Cloud split — execution target is per-turn) */}
      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <div className="px-4 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          Recent Chats
        </div>
        <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
          {conversations.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-muted-foreground">No conversations yet</p>
          ) : (
            conversations.map((conv) => {
              const active = conv.id === activeConversationId
              return (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => onSelectConversation(conv.id)}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                    active
                      ? 'bg-muted font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                  }`}
                >
                  <MessageSquare className="size-3.5 shrink-0" />
                  <span className="truncate">{conv.title || 'New conversation'}</span>
                </button>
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
              <span>Desktop Settings</span>
            </button>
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
                <span>Admin Panel</span>
              </span>
              <ExternalLink className="size-3 text-muted-foreground" />
            </button>
            <button
              type="button"
              onClick={() => onChangeTheme(theme === 'dark' ? 'light' : 'dark')}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-foreground hover:bg-muted"
            >
              {theme === 'dark' ? (
                <Sun className="size-3.5 text-muted-foreground" />
              ) : (
                <Moon className="size-3.5 text-muted-foreground" />
              )}
              <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
            </button>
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
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => setPopoverOpen((v) => !v)}
          className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
        >
          <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-muted text-xs font-medium text-foreground">
            {initials}
          </span>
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
