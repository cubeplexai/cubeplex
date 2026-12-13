import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  cancelActiveRun,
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
import type { AuthState, BridgeStateSnapshot, DesktopSettings, ServerProfile } from '@shared/types'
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
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [settings, setSettings] = useState<DesktopSettings>({
    hideToTrayOnClose: false,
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
  const [bridgeState, setBridgeState] = useState<BridgeStateSnapshot>({
    status: 'disconnected',
    killSwitchActive: false,
    approvalMode: 'ask',
    roots: [],
    changedFiles: [],
    browser: {
      connected: false,
      relayPort: null,
      pairingToken: '',
      authorizedTabs: [],
    },
    gui: {
      enabled: false,
      available: false,
      binaryPath: null,
      permissions: {
        accessibility: 'unknown',
        screenRecording: 'unknown',
      },
    },
  })

  const abortRef = useRef<AbortController | null>(null)
  const activeRunIdRef = useRef<string | null>(null)
  const streamTokenRef = useRef(0)
  const sendingRef = useRef(false)
  const skipBootstrapForConvRef = useRef<string | null>(null)
  const prevAuthRef = useRef<AuthState | null>(null)

  const abortActiveStream = useCallback(() => {
    streamTokenRef.current += 1
    sendingRef.current = false
    abortRef.current?.abort()
    abortRef.current = null
    activeRunIdRef.current = null
    setIsStreaming(false)
  }, [])

  const resetWorkbenchState = useCallback(() => {
    abortActiveStream()
    skipBootstrapForConvRef.current = null
    setExecutionTarget('cloud_sandbox')
    setUser(null)
    setWorkspaces([])
    setActiveWorkspaceId(null)
    setConversations([])
    setActiveConversationId(null)
    setMessages([])
    setStreamError(null)
  }, [abortActiveStream])

  const refreshProfiles = useCallback(async () => {
    const res = await bridge.profiles.list()
    setProfiles(res.profiles)
    setActiveProfileId(res.activeProfileId)
  }, [bridge])

  useEffect(() => {
    let active = true
    void Promise.all([
      refreshProfiles(),
      bridge.auth.getState(),
      bridge.settings.get(),
      bridge.bridge.getState(),
    ])
      .then(([, authState, desktopSettings, snap]) => {
        if (!active) return
        prevAuthRef.current = authState
        setAuth(authState)
        setSettings(desktopSettings)
        setBridgeState(snap)
        setApprovalMode(snap.approvalMode)
        setBootstrapError(null)
      })
      .catch((err: unknown) => {
        if (!active) return
        setBootstrapError(
          err instanceof Error ? err.message : 'Failed to initialize CubePlex Desktop',
        )
      })
    const unsubAuth = bridge.auth.onAuthChanged((next) => {
      const prev = prevAuthRef.current
      prevAuthRef.current = next
      if (prev && (prev.profileId !== next.profileId || !next.authenticated)) {
        resetWorkbenchState()
      }
      setAuth(next)
    })
    const unsubBridge = bridge.bridge.onStateChanged((snap) => {
      setBridgeState(snap)
      setApprovalMode(snap.approvalMode)
    })
    return () => {
      active = false
      unsubAuth()
      unsubBridge()
    }
  }, [bridge, refreshProfiles, resetWorkbenchState])

  useEffect(() => {
    if (!auth?.deviceId) {
      setExecutionTarget('cloud_sandbox')
    }
  }, [auth?.deviceId])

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
  const activeProfileBaseUrl = activeProfile?.baseUrl ?? ''
  const activeProfileKey = activeProfile?.id ?? ''

  const apiClient = useMemo(() => {
    if (!activeProfileKey || !activeProfileBaseUrl) return null
    return createDesktopApiClient(activeProfileKey, activeProfileBaseUrl, bridge)
  }, [activeProfileKey, activeProfileBaseUrl, bridge])

  useEffect(() => {
    if (!apiClient) return
    apiClient.setWorkspaceId(activeWorkspaceId)
  }, [apiClient, activeWorkspaceId])

  useEffect(() => {
    if (!apiClient) return
    let active = true
    const unsubscribe = apiClient.onUnauthorized(() => {
      if (!active) return
      resetWorkbenchState()
      void bridge.auth
        .getState()
        .then((latest) => {
          if (!active || latest.profileId !== activeProfileKey) return
          if (!latest.authenticated && latest.error == null) {
            // Preserve clean explicit sign-out without injecting a spurious error.
            setAuth(latest)
            return
          }
          setAuth({
            ...latest,
            authenticated: false,
            error: latest.error || 'Session expired. Please sign in again.',
          })
        })
        .catch(() => {
          if (!active) return
          setAuth((prev) =>
            prev && prev.profileId === activeProfileKey
              ? { ...prev, authenticated: false, error: 'Session expired. Please sign in again.' }
              : prev,
          )
        })
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [apiClient, activeProfileKey, bridge, resetWorkbenchState])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated || auth.profileId !== activeProfileKey) return
    let active = true
    void Promise.all([getMe(apiClient), listWorkspaces(apiClient)])
      .then(([me, wsList]) => {
        if (!active) return
        setUser(me)
        setWorkspaces(wsList)
        setActiveWorkspaceId((prev) =>
          prev && wsList.some((w) => w.id === prev) ? prev : (wsList[0]?.id ?? null),
        )
      })
      .catch((err: unknown) => {
        if (!active) return
        setStreamError(err instanceof Error ? err.message : 'Failed to load workspaces')
      })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, auth?.profileId, activeProfileKey])

  useEffect(() => {
    if (
      !apiClient ||
      !auth?.authenticated ||
      auth.profileId !== activeProfileKey ||
      !activeWorkspaceId
    ) {
      return
    }
    apiClient.setWorkspaceId(activeWorkspaceId)
    let active = true
    void listConversations(apiClient)
      .then((convs) => {
        if (!active) return
        setConversations(convs)
        setActiveConversationId((prev) =>
          prev && convs.some((c) => c.id === prev) ? prev : (convs[0]?.id ?? null),
        )
      })
      .catch((err: unknown) => {
        if (!active) return
        setStreamError(err instanceof Error ? err.message : 'Failed to load conversations')
      })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, auth?.profileId, activeProfileKey, activeWorkspaceId])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated || !activeConversationId) {
      return
    }
    if (skipBootstrapForConvRef.current === activeConversationId) {
      skipBootstrapForConvRef.current = null
      return
    }
    let active = true
    void getConversationBootstrap(apiClient, activeConversationId)
      .then(({ bootstrap }) => {
        if (!active || !bootstrap) return
        const normalized = bootstrap.messages.map((msg, idx) => ({
          ...msg,
          id:
            msg.id ||
            (msg.seq != null
              ? `history-${activeConversationId}-${msg.seq}`
              : `history-${activeConversationId}-${idx}`),
        }))
        setMessages(normalized)
      })
      .catch((err: unknown) => {
        if (!active) return
        setStreamError(err instanceof Error ? err.message : 'Failed to load conversation history')
      })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, activeConversationId])

  const handleNewChat = async () => {
    if (!apiClient || !activeWorkspaceId) return
    abortActiveStream()
    const myToken = ++streamTokenRef.current
    setStreamError(null)
    try {
      const created = await createConversation(apiClient, 'New conversation')
      if (streamTokenRef.current !== myToken) return
      skipBootstrapForConvRef.current = created.id
      setConversations((prev) => [created, ...prev])
      setActiveConversationId(created.id)
      setMessages([])
    } catch (err) {
      if (streamTokenRef.current === myToken) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create conversation')
      }
    }
  }

  const handleSend = async (content: string): Promise<boolean> => {
    if (!apiClient || !activeWorkspaceId || sendingRef.current) return false
    sendingRef.current = true
    const myStreamToken = ++streamTokenRef.current
    setStreamError(null)
    let convId = activeConversationId
    try {
      if (!convId) {
        const created = await createConversation(apiClient, content.slice(0, 60))
        if (streamTokenRef.current !== myStreamToken) {
          return false
        }
        skipBootstrapForConvRef.current = created.id
        setConversations((prev) => [created, ...prev])
        setActiveConversationId(created.id)
        convId = created.id
      }
    } catch (err) {
      if (streamTokenRef.current === myStreamToken) {
        sendingRef.current = false
        setStreamError(err instanceof Error ? err.message : 'Failed to create conversation')
      }
      return false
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
    activeRunIdRef.current = null
    let acc = ''

    try {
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
          onRunId: (rid) => {
            if (streamTokenRef.current === myStreamToken) {
              activeRunIdRef.current = rid
            }
          },
        },
      )) {
        if (streamTokenRef.current !== myStreamToken) break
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
          if (!acc) {
            setMessages((prev) => prev.filter((m) => m.id !== assistantId))
          }
          break
        } else if (ev.type === 'done') {
          break
        }
      }
    } catch (err) {
      if (streamTokenRef.current === myStreamToken && (err as Error).name !== 'AbortError') {
        setStreamError(err instanceof Error ? err.message : 'Failed to send message')
        if (!acc) {
          setMessages((prev) => prev.filter((m) => m.id !== assistantId))
        }
      }
    } finally {
      if (streamTokenRef.current === myStreamToken) {
        sendingRef.current = false
        abortRef.current = null
        activeRunIdRef.current = null
        setIsStreaming(false)
      }
    }
    return true
  }

  const handleStop = () => {
    const runId = activeRunIdRef.current
    const convId = activeConversationId
    abortActiveStream()
    if (apiClient && convId && runId) {
      void cancelActiveRun(apiClient, convId, runId).catch(() => {})
    }
  }

  if (bootstrapError) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6 text-xs text-destructive">
        {bootstrapError}
      </div>
    )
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
          resetWorkbenchState()
          await bridge.profiles.switchActive(id)
          await refreshProfiles()
        }}
        onAddProfile={async (url, label) => {
          resetWorkbenchState()
          await bridge.profiles.add(url, label)
          await refreshProfiles()
        }}
        onRemoveProfile={async (id) => {
          resetWorkbenchState()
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
          abortActiveStream()
          setActiveWorkspaceId(wsId)
          setActiveConversationId(null)
          setMessages([])
          setStreamError(null)
        }}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={(convId) => {
          if (convId === activeConversationId) return
          abortActiveStream()
          setMessages([])
          setStreamError(null)
          setActiveConversationId(convId)
        }}
        onNewChat={() => void handleNewChat()}
        onOpenArtifacts={() => {
          setRightPanelTab('artifacts')
          setRightPanelOpen(true)
        }}
        user={user}
        activeProfile={activeProfile}
        theme={settings.theme}
        onChangeTheme={(theme) => {
          void bridge.settings
            .update({ theme })
            .then(setSettings)
            .catch(() => {})
        }}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenExternal={(relPath) => {
          void bridge.shell.openExternal(`${activeProfile.baseUrl}${relPath}`).catch(() => {})
        }}
        onSignOut={() => {
          resetWorkbenchState()
          void bridge.auth.logout(activeProfile.id).catch(() => {})
        }}
      />

      <ChatWorkbench
        title={activeConv?.title ?? 'New conversation'}
        messages={messages}
        isStreaming={isStreaming}
        error={streamError}
        executionTarget={executionTarget}
        onChangeExecutionTarget={setExecutionTarget}
        approvalMode={approvalMode}
        onChangeApprovalMode={(mode) => {
          setApprovalMode(mode)
          void bridge.bridge.setApprovalMode(mode).catch(() => {})
        }}
        hasLocalDevice={Boolean(auth.deviceId)}
        platform={bridge.platform}
        rightPanelOpen={rightPanelOpen}
        onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
        onSend={handleSend}
        onStop={handleStop}
      />

      {rightPanelOpen && (
        <RightPanel
          tab={rightPanelTab}
          onChangeTab={setRightPanelTab}
          onClose={() => setRightPanelOpen(false)}
          executionTarget={executionTarget}
          deviceId={auth.deviceId}
          bridgeState={bridgeState}
          onAddRoot={() => void bridge.bridge.addRootDialog().catch(() => {})}
          onRemoveRoot={(id) => void bridge.bridge.removeRoot(id).catch(() => {})}
          onRevealPath={(targetPath) =>
            void bridge.shell.revealInFileManager(targetPath).catch(() => {})
          }
          onTriggerKillSwitch={() => void bridge.bridge.triggerKillSwitch().catch(() => {})}
          onResumeKillSwitch={() => void bridge.bridge.resumeKillSwitch().catch(() => {})}
          onDisconnectBrowserTab={(tabId) =>
            void bridge.bridge.disconnectBrowserTab(tabId).catch(() => {})
          }
          onDisconnectAllBrowserTabs={() =>
            void bridge.bridge.disconnectAllBrowserTabs().catch(() => {})
          }
          onToggleGuiEnabled={(enabled) =>
            void bridge.bridge.setGuiEnabled(enabled).catch(() => {})
          }
          onRefreshGuiStatus={() => void bridge.bridge.refreshGuiStatus().catch(() => {})}
          onOpenPrivacySettings={(pane) =>
            void bridge.bridge.openPrivacySettings(pane).catch(() => {})
          }
          platform={bridge.platform}
        />
      )}

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={async (patch) => {
          try {
            const next = await bridge.settings.update(patch)
            setSettings(next)
          } catch {
            // Keep existing settings on write failure.
          }
        }}
        profiles={profiles}
        activeProfileId={activeProfile.id}
        onSwitchProfile={async (id) => {
          resetWorkbenchState()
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
