import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createConversation,
  getConversationBootstrap,
  getMe,
  listConversations,
  listWorkspaces,
  streamMessages,
  type Conversation,
  type ExecutionTargetType,
  type MeResult,
  type Message,
  type Workspace,
} from '@cubeplex/core'
import type { AuthState, DesktopSettings, ServerProfile } from '@shared/types'
import { createDesktopApiClient, getDesktopBridge } from './lib/desktopBridge'
import { ServerLoginScreen } from './components/ServerLoginScreen'
import { Sidebar } from './components/Sidebar'
import { ChatWorkbench, type ApprovalMode } from './components/ChatWorkbench'
import { RightPanel, type RightPanelTab } from './components/RightPanel'
import { SettingsModal } from './components/SettingsModal'

export function App() {
  const bridge = useMemo(() => getDesktopBridge(), [])
  const [profiles, setProfiles] = useState<ServerProfile[]>([])
  const [activeProfileId, setActiveProfileId] = useState<string>('')
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [settings, setSettings] = useState<DesktopSettings>({
    hideToTrayOnClose: true,
    theme: 'system',
    locale: 'en',
  })

  const [user, setUser] = useState<MeResult | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [executionTarget, setExecutionTarget] = useState<ExecutionTargetType>('cloud_sandbox')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('ask')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>('environment')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const refreshProfiles = useCallback(async () => {
    const res = await bridge.profiles.list()
    setProfiles(res.profiles)
    setActiveProfileId(res.activeProfileId)
  }, [bridge])

  useEffect(() => {
    void Promise.all([refreshProfiles(), bridge.auth.getState(), bridge.settings.get()]).then(
      ([, authState, desktopSettings]) => {
        setAuth(authState)
        setSettings(desktopSettings)
      },
    )
    return bridge.auth.onAuthChanged((next) => {
      setAuth(next)
    })
  }, [bridge, refreshProfiles])

  useEffect(() => {
    const root = document.documentElement
    const dark =
      settings.theme === 'dark' ||
      (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    root.classList.toggle('dark', dark)
  }, [settings.theme])

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null,
    [profiles, activeProfileId],
  )

  const apiClient = useMemo(() => {
    if (!activeProfile) return null
    const client = createDesktopApiClient(activeProfile.baseUrl, bridge)
    if (activeWorkspaceId) client.setWorkspaceId(activeWorkspaceId)
    return client
  }, [activeProfile, activeWorkspaceId, bridge])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated) return
    let active = true
    void Promise.all([getMe(apiClient), listWorkspaces(apiClient)]).then(([me, wsList]) => {
      if (!active) return
      setUser(me)
      setWorkspaces(wsList)
      setActiveWorkspaceId((prev) =>
        prev && wsList.some((w) => w.id === prev) ? prev : (wsList[0]?.id ?? null),
      )
    })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated || !activeWorkspaceId) return
    apiClient.setWorkspaceId(activeWorkspaceId)
    let active = true
    void listConversations(apiClient).then((convs) => {
      if (!active) return
      setConversations(convs)
      setActiveConversationId((prev) =>
        prev && convs.some((c) => c.id === prev) ? prev : (convs[0]?.id ?? null),
      )
    })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, activeWorkspaceId])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated || !activeConversationId) {
      return
    }
    let active = true
    void getConversationBootstrap(apiClient, activeConversationId).then(({ bootstrap }) => {
      if (!active || !bootstrap) return
      setMessages(bootstrap.messages)
    })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, activeConversationId])

  const handleNewChat = async () => {
    if (!apiClient || !activeWorkspaceId) return
    const created = await createConversation(apiClient, 'New conversation')
    setConversations((prev) => [created, ...prev])
    setActiveConversationId(created.id)
    setMessages([])
  }

  const handleSend = async (content: string) => {
    if (!apiClient || !activeWorkspaceId) return
    setStreamError(null)
    let convId = activeConversationId
    if (!convId) {
      const created = await createConversation(apiClient, content.slice(0, 60))
      setConversations((prev) => [created, ...prev])
      setActiveConversationId(created.id)
      convId = created.id
    }

    const userMsg: Message = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: [{ type: 'text', text: content }],
      timestamp: Date.now(),
    }
    const assistantId = `local-assistant-${Date.now()}`
    const assistantPlaceholder: Message = {
      id: assistantId,
      role: 'assistant',
      content: [],
      timestamp: Date.now(),
    }
    setMessages((prev) => [...prev, userMsg, assistantPlaceholder])
    setIsStreaming(true)

    const controller = new AbortController()
    abortRef.current = controller
    try {
      let acc = ''
      for await (const ev of streamMessages(
        apiClient,
        convId,
        content,
        undefined,
        controller.signal,
        {
          execution_target_type: executionTarget,
          ...(executionTarget === 'desktop_device' && auth?.deviceId
            ? { execution_device_id: auth.deviceId }
            : {}),
        },
      )) {
        if (ev.type === 'text_delta' && typeof ev.data?.content === 'string') {
          acc += ev.data.content
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, content: [{ type: 'text', text: acc }] } : m,
            ),
          )
        } else if (ev.type === 'error') {
          const detail =
            typeof ev.data?.message === 'string' ? ev.data.message : 'Streaming run failed'
          setStreamError(detail)
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setStreamError(err instanceof Error ? err.message : 'Failed to send message')
      }
    } finally {
      abortRef.current = null
      setIsStreaming(false)
    }
  }

  if (!auth || !activeProfile) {
    return (
      <div className="flex h-full items-center justify-center bg-background text-xs text-muted-foreground">
        Loading CubePlex Desktop…
      </div>
    )
  }

  if (!auth.authenticated) {
    return (
      <ServerLoginScreen
        profiles={profiles}
        activeProfileId={activeProfile.id}
        authError={auth.error ?? null}
        onSelectProfile={async (id) => {
          await bridge.profiles.switchActive(id)
          await refreshProfiles()
        }}
        onAddProfile={async (url, label) => {
          await bridge.profiles.add(url, label)
          await refreshProfiles()
        }}
        onRemoveProfile={async (id) => {
          await bridge.profiles.remove(id)
          await refreshProfiles()
        }}
        onStartLogin={async (id) => {
          await bridge.auth.startLogin(id)
        }}
      />
    )
  }

  const activeConv = conversations.find((c) => c.id === activeConversationId)

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-foreground">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        onSelectWorkspace={(wsId) => {
          setActiveWorkspaceId(wsId)
          setActiveConversationId(null)
          setMessages([])
        }}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={(convId) => setActiveConversationId(convId)}
        onNewChat={() => void handleNewChat()}
        onOpenArtifacts={() => {
          setRightPanelTab('artifacts')
          setRightPanelOpen(true)
        }}
        user={user}
        activeProfile={activeProfile}
        theme={settings.theme}
        onChangeTheme={(theme) => {
          void bridge.settings.update({ theme }).then(setSettings)
        }}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenExternal={(relPath) => {
          void bridge.shell.openExternal(`${activeProfile.baseUrl}${relPath}`)
        }}
        onSignOut={() => void bridge.auth.logout()}
      />

      <ChatWorkbench
        title={activeConv?.title ?? 'New conversation'}
        messages={messages}
        isStreaming={isStreaming}
        error={streamError}
        executionTarget={executionTarget}
        onChangeExecutionTarget={setExecutionTarget}
        approvalMode={approvalMode}
        onChangeApprovalMode={setApprovalMode}
        hasLocalDevice={Boolean(auth.deviceId)}
        rightPanelOpen={rightPanelOpen}
        onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
        onSend={handleSend}
        onStop={() => abortRef.current?.abort()}
      />

      {rightPanelOpen && (
        <RightPanel
          tab={rightPanelTab}
          onChangeTab={setRightPanelTab}
          onClose={() => setRightPanelOpen(false)}
          executionTarget={executionTarget}
          deviceId={auth.deviceId}
        />
      )}

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={async (patch) => {
          const next = await bridge.settings.update(patch)
          setSettings(next)
        }}
        profiles={profiles}
        activeProfileId={activeProfile.id}
        onSwitchProfile={async (id) => {
          await bridge.profiles.switchActive(id)
          await refreshProfiles()
          setSettingsOpen(false)
        }}
        deviceId={auth.deviceId}
        appVersion={bridge.appVersion}
      />
    </div>
  )
}
