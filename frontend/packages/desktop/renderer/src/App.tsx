import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  cancelActiveRun,
  createConversation,
  createTopicConversation,
  getConversationBootstrap,
  getHistoryWindow,
  getMe,
  getTopic,
  listConversations,
  listTopics,
  listWorkspaces,
  streamMessages,
  type Conversation,
  type ExecutionTargetType,
  type MeResult,
  type Message,
  type Topic,
  type Workspace,
} from '@cubeplex/core'
import type { AuthState, BridgeStateSnapshot, DesktopSettings, ServerProfile } from '@shared/types'
import { createDesktopApiClient, getDesktopBridge } from './lib/desktopBridge'
import { ServerLoginScreen } from './components/ServerLoginScreen'
import { Sidebar } from './components/Sidebar'
import { ChatWorkbench, type ApprovalMode } from './components/ChatWorkbench'
import { RightPanel, type RightPanelTab } from './components/RightPanel'
import { SettingsModal } from './components/SettingsModal'
import { OnboardingModal } from './components/OnboardingModal'

function normalizeHistoryMessages(convId: string, list: Message[]): Message[] {
  return list.map((msg, idx) => ({
    ...msg,
    id: msg.id || (msg.seq != null ? `history-${convId}-${msg.seq}` : `history-${convId}-${idx}`),
  }))
}

export function App() {
  const bridge = useMemo(() => getDesktopBridge(), [])
  const [profiles, setProfiles] = useState<ServerProfile[]>([])
  const [activeProfileId, setActiveProfileId] = useState<string>('')
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [settings, setSettings] = useState<DesktopSettings>({
    hideToTrayOnClose: false,
    theme: 'system',
    locale: 'en',
    onboardingCompleted: true,
  })
  const [onboardingOpen, setOnboardingOpen] = useState(false)

  const [user, setUser] = useState<MeResult | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null)
  const [topics, setTopics] = useState<Topic[]>([])
  const [topicConversations, setTopicConversations] = useState<Record<string, Conversation[]>>({})
  const [loadingTopicIds, setLoadingTopicIds] = useState<Record<string, boolean>>({})
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [loadingConversations, setLoadingConversations] = useState(false)
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [oldestSeq, setOldestSeq] = useState<number | null>(null)
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false)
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
  const fetchedTopicIdsRef = useRef<Set<string>>(new Set())
  const loadingOlderRef = useRef(false)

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
    fetchedTopicIdsRef.current.clear()
    loadingOlderRef.current = false
    setExecutionTarget('cloud_sandbox')
    setUser(null)
    setWorkspaces([])
    setActiveWorkspaceId(null)
    setTopics([])
    setTopicConversations({})
    setLoadingTopicIds({})
    setConversations([])
    setLoadingConversations(false)
    setActiveConversationId(null)
    setMessages([])
    setLoadingMessages(false)
    setOldestSeq(null)
    setHasOlderMessages(false)
    setLoadingOlderMessages(false)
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
        setSettingsLoaded(true)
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

  // Trigger first-run onboarding automatically after authentication.
  useEffect(() => {
    if (auth?.authenticated && settingsLoaded && !settings.onboardingCompleted) {
      setOnboardingOpen(true)
    }
  }, [auth?.authenticated, settingsLoaded, settings.onboardingCompleted])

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
    fetchedTopicIdsRef.current.clear()
    setTopicConversations({})
    setLoadingTopicIds({})
    setLoadingConversations(true)
    let active = true
    void Promise.all([
      listConversations(apiClient),
      listTopics(apiClient).catch(() => ({ items: [] as Topic[] })),
    ])
      .then(([convs, topicsRes]) => {
        if (!active) return
        setConversations(convs)
        setTopics(topicsRes.items)
        setActiveConversationId((prev) =>
          prev && convs.some((c) => c.id === prev) ? prev : (convs[0]?.id ?? null),
        )
      })
      .catch((err: unknown) => {
        if (!active) return
        setStreamError(err instanceof Error ? err.message : 'Failed to load conversations')
      })
      .finally(() => {
        if (active) setLoadingConversations(false)
      })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, auth?.profileId, activeProfileKey, activeWorkspaceId])

  useEffect(() => {
    if (!apiClient || !auth?.authenticated || !activeConversationId) {
      setLoadingMessages(false)
      setOldestSeq(null)
      setHasOlderMessages(false)
      setLoadingOlderMessages(false)
      return
    }
    if (skipBootstrapForConvRef.current === activeConversationId) {
      skipBootstrapForConvRef.current = null
      setLoadingMessages(false)
      setOldestSeq(null)
      setHasOlderMessages(false)
      return
    }
    let active = true
    loadingOlderRef.current = false
    setLoadingOlderMessages(false)
    setLoadingMessages(true)
    setOldestSeq(null)
    setHasOlderMessages(false)
    void getConversationBootstrap(apiClient, activeConversationId)
      .then(({ bootstrap }) => {
        if (!active || !bootstrap) return
        const normalized = normalizeHistoryMessages(activeConversationId, bootstrap.messages)
        setMessages(normalized)
        setOldestSeq(bootstrap.oldest_seq ?? null)
        setHasOlderMessages(Boolean(bootstrap.has_more))
      })
      .catch((err: unknown) => {
        if (!active) return
        setStreamError(err instanceof Error ? err.message : 'Failed to load conversation history')
      })
      .finally(() => {
        if (active) setLoadingMessages(false)
      })
    return () => {
      active = false
    }
  }, [apiClient, auth?.authenticated, activeConversationId])

  const handleExpandTopic = useCallback(
    (topicId: string) => {
      if (!apiClient || !activeWorkspaceId) return
      if (fetchedTopicIdsRef.current.has(topicId)) return
      fetchedTopicIdsRef.current.add(topicId)
      setLoadingTopicIds((prev) => ({ ...prev, [topicId]: true }))
      void getTopic(apiClient, topicId)
        .then((detail) => {
          setTopicConversations((prev) => ({
            ...prev,
            [topicId]: detail.conversations,
          }))
        })
        .catch(() => {
          fetchedTopicIdsRef.current.delete(topicId)
        })
        .finally(() => {
          setLoadingTopicIds((prev) => ({ ...prev, [topicId]: false }))
        })
    },
    [apiClient, activeWorkspaceId],
  )

  const handleLoadEarlier = useCallback(() => {
    if (
      !apiClient ||
      !activeConversationId ||
      oldestSeq == null ||
      !hasOlderMessages ||
      loadingOlderRef.current
    ) {
      return
    }
    const targetConvId = activeConversationId
    loadingOlderRef.current = true
    setLoadingOlderMessages(true)
    void getHistoryWindow(apiClient, targetConvId, { beforeSeq: oldestSeq })
      .then((page) => {
        if (targetConvId !== activeConversationId) return
        const older = normalizeHistoryMessages(targetConvId, page.messages)
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id))
          const uniqueOlder = older.filter((m) => !seen.has(m.id))
          return [...uniqueOlder, ...prev]
        })
        setOldestSeq(page.oldest_seq ?? null)
        setHasOlderMessages(Boolean(page.has_more))
      })
      .catch((err: unknown) => {
        if (targetConvId === activeConversationId) {
          setStreamError(err instanceof Error ? err.message : 'Failed to load earlier messages')
        }
      })
      .finally(() => {
        loadingOlderRef.current = false
        setLoadingOlderMessages(false)
      })
  }, [apiClient, activeConversationId, oldestSeq, hasOlderMessages])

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
      setOldestSeq(null)
      setHasOlderMessages(false)
    } catch (err) {
      if (streamTokenRef.current === myToken) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create conversation')
      }
    }
  }

  const handleNewTopicChat = async (topicId: string) => {
    if (!apiClient || !activeWorkspaceId) return
    abortActiveStream()
    const myToken = ++streamTokenRef.current
    setStreamError(null)
    try {
      const res = await createTopicConversation(apiClient, topicId, 'New conversation')
      if (streamTokenRef.current !== myToken) return
      const nowIso = new Date().toISOString()
      const created: Conversation = {
        id: res.conversation.id,
        title: res.conversation.title,
        topic_id: res.conversation.topic_id,
        is_pinned: false,
        is_group_chat: false,
        created_at: nowIso,
        updated_at: nowIso,
        model_key: null,
        reasoning: null,
      }
      skipBootstrapForConvRef.current = created.id
      setConversations((prev) => [created, ...prev])
      setTopicConversations((prev) => ({
        ...prev,
        [topicId]: [created, ...(prev[topicId] ?? [])],
      }))
      setActiveConversationId(created.id)
      setMessages([])
      setOldestSeq(null)
      setHasOlderMessages(false)
    } catch (err) {
      if (streamTokenRef.current === myToken) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create topic conversation')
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

  const handleCompleteOnboarding = useCallback(() => {
    setOnboardingOpen(false)
    if (!settings.onboardingCompleted) {
      void bridge.settings
        .update({ onboardingCompleted: true })
        .then(setSettings)
        .catch(() => {})
    }
  }, [bridge.settings, settings.onboardingCompleted])

  const activeConv = useMemo(() => {
    if (!activeConversationId) return undefined
    const direct = conversations.find((c) => c.id === activeConversationId)
    if (direct) return direct
    for (const list of Object.values(topicConversations)) {
      const found = list.find((c) => c.id === activeConversationId)
      if (found) return found
    }
    return undefined
  }, [activeConversationId, conversations, topicConversations])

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
          setOldestSeq(null)
          setHasOlderMessages(false)
          setStreamError(null)
        }}
        topics={topics}
        topicConversations={topicConversations}
        loadingTopicIds={loadingTopicIds}
        conversations={conversations}
        loadingConversations={loadingConversations}
        activeConversationId={activeConversationId}
        onSelectConversation={(convId) => {
          if (convId === activeConversationId) return
          abortActiveStream()
          setMessages([])
          setOldestSeq(null)
          setHasOlderMessages(false)
          setStreamError(null)
          setActiveConversationId(convId)
        }}
        onExpandTopic={handleExpandTopic}
        onNewChat={() => void handleNewChat()}
        onNewTopicChat={(topicId) => void handleNewTopicChat(topicId)}
        onOpenArtifacts={() => {
          setRightPanelTab('artifacts')
          setRightPanelOpen(true)
        }}
        user={user}
        activeProfile={activeProfile}
        apiClient={apiClient}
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
        conversationId={activeConversationId}
        title={activeConv?.title ?? 'New conversation'}
        messages={messages}
        loadingMessages={loadingMessages}
        hasOlderMessages={hasOlderMessages}
        loadingOlderMessages={loadingOlderMessages}
        onLoadEarlier={handleLoadEarlier}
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
        onOpenExternalUrl={(url) => {
          void bridge.shell.openExternal(url).catch(() => {})
        }}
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
        onOpenOnboarding={() => setOnboardingOpen(true)}
      />

      <OnboardingModal
        open={onboardingOpen}
        platform={bridge.platform}
        bridgeState={bridgeState}
        approvalMode={approvalMode}
        onAddRoot={() => void bridge.bridge.addRootDialog().catch(() => {})}
        onRemoveRoot={(id) => void bridge.bridge.removeRoot(id).catch(() => {})}
        onRefreshGuiStatus={() => void bridge.bridge.refreshGuiStatus().catch(() => {})}
        onOpenPrivacySettings={(pane) =>
          void bridge.bridge.openPrivacySettings(pane).catch(() => {})
        }
        onChangeApprovalMode={(mode) => {
          setApprovalMode(mode)
          void bridge.bridge.setApprovalMode(mode).catch(() => {})
        }}
        onComplete={handleCompleteOnboarding}
      />
    </div>
  )
}
