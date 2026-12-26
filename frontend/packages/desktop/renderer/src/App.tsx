import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError,
  cancelActiveRun,
  cancelSteer,
  compactConversation,
  createConversation,
  createTopic,
  createTopicConversation,
  deleteAttachment,
  deleteConversation,
  deleteTopic,
  forkConversation,
  generateConversationTitle,
  getConversationBootstrap,
  getHistoryWindow,
  getMe,
  getTopic,
  listConversations,
  listRecentBackgroundTasks,
  listTopics,
  listWorkspaceMCPConnectors,
  listWorkspaces,
  listWorkspaceSkills,
  renameConversation,
  setPinConversation,
  setTopicPin,
  steerRun,
  streamMessages,
  streamRun,
  streamUserEvents,
  submitAskUserAnswer,
  submitSandboxConfirm,
  updateTopic,
  uploadAttachment,
  type AgentEvent,
  type AttachmentDto,
  type BackgroundTask,
  type Conversation,
  type ExecutionTargetType,
  type MCPEffectiveConnector,
  type MeResult,
  type Message,
  type PendingHitl,
  type SkillInstall,
  type ThinkingLevel,
  type TodoItem,
  type Topic,
  type UsageSummary,
  type Workspace,
} from '@cubeplex/core'
import type {
  AuthState,
  BridgeStateSnapshot,
  BrowserPairingRequestDto,
  DesktopSettings,
  DesktopUpdateState,
  LocalApprovalDecision,
  LocalApprovalRequest,
  QuickEntrySubmitEvent,
  ServerProfile,
} from '@shared/types'
import { createDesktopApiClient, getDesktopBridge } from './lib/desktopBridge'
import { resolveSystemLocale } from '@shared/locale'
import { t } from './lib/i18n'
import { te } from './lib/i18nExtended'
import {
  buildSlashCommandItems,
  fetchWorkspacePresets,
  reasoningFromThinking,
  type WorkspacePresetSummary,
} from './lib/composerHelpers'
import {
  applyInjectedMessageToMessages,
  applyStreamEventToMessages,
  extractStreamEffects,
  isActiveRunReconnectable,
} from './lib/streamReducer'
import {
  EMPTY_STREAM_BANNER_STATE,
  applyBannerEvent,
  enqueueSteer,
  markSteerError,
  markSteerSending,
  markSteerSent,
  removeSteer,
  type PendingSteerItem,
  type StreamBannerState,
} from './lib/streamSteerAndRetry'
import type { PendingAttachmentItem } from './components/ComposerExtras'
import { ServerLoginScreen } from './components/ServerLoginScreen'
import { Sidebar } from './components/Sidebar'
import { ChatWorkbench, type ApprovalMode } from './components/ChatWorkbench'
import { RightPanel, type RightPanelTab } from './components/RightPanel'
import type { CloudSandboxTab } from './components/CloudSandboxPanel'
import { SettingsModal } from './components/SettingsModal'
import { OnboardingModal } from './components/OnboardingModal'
import { ConversationSearchModal } from './components/ConversationSearchModal'
import { LocalApprovalCard } from './components/LocalApprovalCard'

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
  const [settings, setSettings] = useState<DesktopSettings>(() => ({
    hideToTrayOnClose: false,
    theme: 'system',
    locale: resolveSystemLocale(
      typeof navigator !== 'undefined' ? (navigator.languages ?? [navigator.language]) : [],
    ),
    localePreference: 'system',
    onboardingCompleted: true,
  }))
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
  const [statusPhase, setStatusPhase] = useState<string | null>(null)
  const [pendingHitl, setPendingHitl] = useState<PendingHitl | null>(null)
  const [todos, setTodos] = useState<TodoItem[]>([])
  const [usageSummary, setUsageSummary] = useState<UsageSummary | null>(null)
  const [liveArtifactsVersion, setLiveArtifactsVersion] = useState(0)
  const [modelPresets, setModelPresets] = useState<WorkspacePresetSummary[]>([])
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null)
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('default')
  const [workspaceSkills, setWorkspaceSkills] = useState<SkillInstall[]>([])
  const [workspaceMcpConnectors, setWorkspaceMcpConnectors] = useState<MCPEffectiveConnector[]>([])
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentItem[]>([])
  const [executionTarget, setExecutionTarget] = useState<ExecutionTargetType>('cloud_sandbox')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('ask')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>('environment')
  const [cloudSandboxTab, setCloudSandboxTab] = useState<CloudSandboxTab>('files')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [unreadConversationIds, setUnreadConversationIds] = useState<Record<string, true>>({})
  const [localApprovalQueue, setLocalApprovalQueue] = useState<LocalApprovalRequest[]>([])
  const [browserPairingQueue, setBrowserPairingQueue] = useState<BrowserPairingRequestDto[]>([])
  const [pendingSteers, setPendingSteers] = useState<PendingSteerItem[]>([])
  const [streamBanners, setStreamBanners] = useState<StreamBannerState>(EMPTY_STREAM_BANNER_STATE)
  const [streamDisconnected, setStreamDisconnected] = useState(false)
  const [streamDisconnectedMessage, setStreamDisconnectedMessage] = useState<string | null>(null)
  const [retryingConnection, setRetryingConnection] = useState(false)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const [backgroundTasksCount, setBackgroundTasksCount] = useState(0)
  const [updateState, setUpdateState] = useState<DesktopUpdateState>({
    status: 'idle',
    currentVersion: bridge.appVersion,
  })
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
  const disconnectedRunIdRef = useRef<string | null>(null)
  const pausedRunIdRef = useRef<string | null>(null)
  const lastEventIdRef = useRef<string | null>(null)
  const syncInFlightRef = useRef(false)
  const modalOpenRef = useRef(false)
  const resolvedApprovalIdsRef = useRef<Set<string>>(new Set())
  const resolvedPairingIdsRef = useRef<Set<string>>(new Set())
  const draftCreatePromiseRef = useRef<Promise<string | null> | null>(null)
  const streamTokenRef = useRef(0)
  const sendingRef = useRef(false)
  const skipBootstrapForConvRef = useRef<string | null>(null)
  const prevAuthRef = useRef<AuthState | null>(null)
  const fetchedTopicIdsRef = useRef<Set<string>>(new Set())
  const loadingOlderRef = useRef(false)
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map())
  const pendingAttachmentsRef = useRef<PendingAttachmentItem[]>([])
  const conversationsRef = useRef<Conversation[]>([])
  const activeConvIdRef = useRef<string | null>(null)
  const activeWorkspaceIdRef = useRef<string | null>(null)
  const localeRef = useRef(settings.locale)

  useEffect(() => {
    localeRef.current = settings.locale
  }, [settings.locale])

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments
  }, [pendingAttachments])

  useEffect(() => {
    conversationsRef.current = conversations
  }, [conversations])

  useEffect(() => {
    activeConvIdRef.current = activeConversationId
  }, [activeConversationId])

  useEffect(() => {
    activeWorkspaceIdRef.current = activeWorkspaceId
  }, [activeWorkspaceId])

  const clearPendingAttachments = useCallback(() => {
    for (const ac of uploadControllersRef.current.values()) {
      ac.abort()
    }
    uploadControllersRef.current.clear()
    for (const item of pendingAttachmentsRef.current) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
    }
    pendingAttachmentsRef.current = []
    setPendingAttachments([])
  }, [])

  const clearConversationTransientState = useCallback(() => {
    clearPendingAttachments()
    pausedRunIdRef.current = null
    lastEventIdRef.current = null
    setTodos([])
    setUsageSummary(null)
    setPendingHitl(null)
    setStatusPhase(null)
    setStreamError(null)
    setPendingSteers([])
    setStreamBanners(EMPTY_STREAM_BANNER_STATE)
    setStreamDisconnected(false)
    setStreamDisconnectedMessage(null)
    setRetryingConnection(false)
    disconnectedRunIdRef.current = null
    setSelectedArtifactId(null)
    setBackgroundTasksCount(0)
  }, [clearPendingAttachments])

  const abortActiveStream = useCallback(() => {
    streamTokenRef.current += 1
    sendingRef.current = false
    abortRef.current?.abort()
    abortRef.current = null
    activeRunIdRef.current = null
    setIsStreaming(false)
    setRetryingConnection(false)
  }, [])

  const resetWorkbenchState = useCallback(() => {
    abortActiveStream()
    clearConversationTransientState()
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
    setModelPresets([])
    setSelectedModelKey(null)
    setThinkingLevel('default')
    setWorkspaceSkills([])
    setWorkspaceMcpConnectors([])
    setUnreadConversationIds({})
  }, [abortActiveStream, clearConversationTransientState])

  const updateConversationTitleInState = useCallback((convId: string, newTitle: string) => {
    setConversations((prev) => prev.map((c) => (c.id === convId ? { ...c, title: newTitle } : c)))
    setTopicConversations((prev) => {
      let changed = false
      const next: Record<string, Conversation[]> = {}
      for (const [tid, list] of Object.entries(prev)) {
        if (list.some((c) => c.id === convId)) {
          changed = true
          next[tid] = list.map((c) => (c.id === convId ? { ...c, title: newTitle } : c))
        } else {
          next[tid] = list
        }
      }
      return changed ? next : prev
    })
  }, [])

  const consumeEventStream = useCallback(
    async (
      convId: string,
      assistantId: string,
      myStreamToken: number,
      events: AsyncIterable<AgentEvent>,
    ) => {
      let currentAssistantId = assistantId
      let receivedAnyContent = false
      let receivedServerEvent = false
      for await (const ev of events) {
        if (streamTokenRef.current !== myStreamToken || activeConvIdRef.current !== convId) break
        if (ev.run_id || ev.event_id || ev.type !== 'error') {
          receivedServerEvent = true
        }
        setStreamDisconnected(false)
        setStreamDisconnectedMessage(null)
        if (ev.run_id && !activeRunIdRef.current) {
          activeRunIdRef.current = ev.run_id
        }
        if (ev.event_id) {
          lastEventIdRef.current = ev.event_id
        }
        if (
          ev.type === 'text_delta' ||
          ev.type === 'reasoning' ||
          ev.type === 'tool_call' ||
          ev.type === 'tool_call_delta'
        ) {
          receivedAnyContent = true
        }
        const now = Date.now()
        const effects = extractStreamEffects(ev, now)
        setStreamBanners((prev) => applyBannerEvent(prev, ev, now))
        if (
          (ev.type as string) === 'injected_message' ||
          (ev.type as string) === 'steer_injected'
        ) {
          const evData = (ev.data ?? {}) as Record<string, unknown>
          const sid = typeof evData.steer_id === 'string' ? evData.steer_id : null
          const injectedText =
            typeof evData.content === 'string'
              ? evData.content
              : typeof evData.text === 'string'
                ? evData.text
                : null
          setPendingSteers((prev) => markSteerSent(prev, { id: sid, content: injectedText }))
          const nextAssistantId = `local-assistant-${now}-${Math.random().toString(36).slice(2, 6)}`
          const prevAssistantId = currentAssistantId
          currentAssistantId = nextAssistantId
          setMessages((prev) =>
            applyInjectedMessageToMessages(prev, prevAssistantId, nextAssistantId, ev, now),
          )
          receivedAnyContent = true
          continue
        }
        setMessages((prev) => applyStreamEventToMessages(prev, currentAssistantId, ev, now))
        if (effects.todos) setTodos(effects.todos)
        if (effects.usage) setUsageSummary(effects.usage)
        if (effects.pendingHitl !== undefined) {
          if (effects.pendingHitl?.run_id) {
            pausedRunIdRef.current = effects.pendingHitl.run_id
          }
          if (effects.pendingHitl) {
            void bridge.notifications
              ?.notify({
                kind: 'hitl_approval',
                title: 'CubePlex',
                body:
                  effects.pendingHitl.kind === 'sandbox_confirm'
                    ? te(localeRef.current, 'notifCommandApproval')
                    : te(localeRef.current, 'notifAgentInput'),
              })
              .catch(() => {})
          }
          setPendingHitl((prev) => {
            if (effects.pendingHitl === null && effects.clearPendingHitlQuestionId) {
              if (prev && prev.question_id !== effects.clearPendingHitlQuestionId) {
                return prev
              }
            }
            return effects.pendingHitl ?? null
          })
        }
        if (effects.artifact) {
          setLiveArtifactsVersion((v) => v + 1)
        }
        if (effects.statusPhase !== undefined) {
          setStatusPhase(effects.statusPhase)
        }
        if (effects.titleUpdated) {
          updateConversationTitleInState(convId, effects.titleUpdated)
        }
        if (effects.error) {
          setStreamError(effects.error)
          if (!receivedAnyContent) {
            setMessages((prev) => prev.filter((m) => m.id !== currentAssistantId))
          }
          void bridge.notifications
            ?.notify({
              kind: 'run_failed',
              title: 'CubePlex',
              body: effects.error,
            })
            .catch(() => {})
          break
        }
        if (effects.done) {
          setPendingSteers([])
          if (effects.paused && (ev.run_id || activeRunIdRef.current)) {
            pausedRunIdRef.current = ev.run_id ?? activeRunIdRef.current
          } else {
            pausedRunIdRef.current = null
            void bridge.notifications
              ?.notify({
                kind: 'run_completed',
                title: 'CubePlex',
                body: te(localeRef.current, 'notifRunCompleted'),
              })
              .catch(() => {})
          }
          break
        }
      }
      return { receivedAnyContent, receivedServerEvent }
    },
    [bridge, updateConversationTitleInState],
  )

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
      bridge.bridge.getPendingLocalApprovals().catch(() => [] as LocalApprovalRequest[]),
      bridge.bridge.getPendingBrowserPairings?.().catch(() => [] as BrowserPairingRequestDto[]) ??
        Promise.resolve([] as BrowserPairingRequestDto[]),
    ])
      .then(([, authState, desktopSettings, snap, pendingApprovals, pendingPairings]) => {
        if (!active) return
        prevAuthRef.current = authState
        setAuth(authState)
        setSettings(desktopSettings)
        setSettingsLoaded(true)
        if (desktopSettings.defaultExecutionTarget === 'desktop_device' && authState.deviceId) {
          setExecutionTarget('desktop_device')
        } else if (desktopSettings.defaultExecutionTarget === 'cloud_sandbox') {
          setExecutionTarget('cloud_sandbox')
        }
        setBridgeState(snap)
        setApprovalMode(snap.approvalMode)
        if (pendingApprovals.length > 0) {
          setLocalApprovalQueue((prev) => {
            const seen = new Set(prev.map((r) => r.requestId))
            return [
              ...prev,
              ...pendingApprovals.filter(
                (r) => !seen.has(r.requestId) && !resolvedApprovalIdsRef.current.has(r.requestId),
              ),
            ]
          })
        }
        if (pendingPairings.length > 0) {
          setBrowserPairingQueue((prev) => {
            const seen = new Set(prev.map((r) => r.requestId))
            return [
              ...prev,
              ...pendingPairings.filter(
                (r) => !seen.has(r.requestId) && !resolvedPairingIdsRef.current.has(r.requestId),
              ),
            ]
          })
        }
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
    const unsubApproval = bridge.bridge.onLocalApprovalRequest((req) => {
      setLocalApprovalQueue((prev) =>
        prev.some((r) => r.requestId === req.requestId) ? prev : [...prev, req],
      )
    })
    const unsubApprovalResolved = bridge.bridge.onLocalApprovalResolved((requestId) => {
      resolvedApprovalIdsRef.current.add(requestId)
      setLocalApprovalQueue((prev) => prev.filter((r) => r.requestId !== requestId))
    })
    const unsubPairing = bridge.bridge.onBrowserPairingRequest?.((req) => {
      setBrowserPairingQueue((prev) =>
        prev.some((r) => r.requestId === req.requestId) ? prev : [...prev, req],
      )
    })
    const unsubPairingResolved = bridge.bridge.onBrowserPairingResolved?.((requestId) => {
      resolvedPairingIdsRef.current.add(requestId)
      setBrowserPairingQueue((prev) => prev.filter((r) => r.requestId !== requestId))
    })
    return () => {
      active = false
      unsubAuth()
      unsubBridge()
      unsubApproval()
      unsubApprovalResolved()
      unsubPairing?.()
      unsubPairingResolved?.()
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
    } else if (settingsLoaded && settings.defaultExecutionTarget === 'desktop_device') {
      setExecutionTarget('desktop_device')
    }
  }, [auth?.deviceId, settingsLoaded, settings.defaultExecutionTarget])

  useEffect(() => {
    const root = document.documentElement
    const applyTheme = () => {
      const dark =
        settings.theme === 'dark' ||
        (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      root.classList.toggle('dark', dark)
    }
    applyTheme()
    if (settings.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', applyTheme)
    return () => mq.removeEventListener('change', applyTheme)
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
      fetchWorkspacePresets(apiClient).catch(() => [] as WorkspacePresetSummary[]),
      listWorkspaceSkills(apiClient).catch(() => ({
        org_skills: [] as SkillInstall[],
        workspace_skills: [] as SkillInstall[],
      })),
      listWorkspaceMCPConnectors(apiClient, activeWorkspaceId).catch(
        () => [] as MCPEffectiveConnector[],
      ),
    ])
      .then(([convs, topicsRes, presets, skillsRes, mcpList]) => {
        if (!active) return
        setConversations(convs)
        setTopics(topicsRes.items)
        setModelPresets(presets)
        setSelectedModelKey((prev) => (prev && presets.some((p) => p.key === prev) ? prev : null))
        setThinkingLevel('default')
        setWorkspaceSkills([...skillsRes.workspace_skills, ...skillsRes.org_skills])
        setWorkspaceMcpConnectors(mcpList)
        setActiveConversationId((prev) => (prev && convs.some((c) => c.id === prev) ? prev : null))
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
    setTodos([])
    setUsageSummary(null)
    setPendingHitl(null)
    setStatusPhase(null)
    void getConversationBootstrap(apiClient, activeConversationId)
      .then(({ bootstrap }) => {
        if (!active || !bootstrap) return
        const normalized = normalizeHistoryMessages(activeConversationId, bootstrap.messages)
        setMessages(normalized)
        if (normalized.length > 0 && bootstrap.last_execution_target_type) {
          if (bootstrap.last_execution_target_type === 'desktop_device' && auth?.deviceId) {
            setExecutionTarget('desktop_device')
          } else {
            setExecutionTarget('cloud_sandbox')
          }
        }
        setOldestSeq(bootstrap.oldest_seq ?? null)
        setHasOlderMessages(Boolean(bootstrap.has_more))
        setTodos(bootstrap.todos ?? [])
        setPendingHitl(bootstrap.pending_hitl ?? null)
        pausedRunIdRef.current = bootstrap.pending_hitl?.run_id ?? null
        lastEventIdRef.current = bootstrap.active_run?.last_event_id ?? null
        setPendingSteers(
          (bootstrap.pending_steers ?? []).map((s) => ({
            id: s.steer_id,
            content: s.content,
            createdAt: Date.parse(s.created_at) || Date.now(),
            status: s.state === 'failed' ? 'error' : 'queued',
          })),
        )
        if (
          bootstrap.background_summary?.has_inflight ||
          bootstrap.background_summary?.has_pending
        ) {
          void listRecentBackgroundTasks(apiClient, activeConversationId)
            .then((tasks) => {
              if (!active) return
              const activeCount = tasks.filter(
                (task) =>
                  task.state === 'starting' ||
                  task.state === 'running' ||
                  task.state === 'waiting_input',
              ).length
              setBackgroundTasksCount(activeCount)
            })
            .catch(() => {})
        } else {
          setBackgroundTasksCount(0)
        }
        if (bootstrap.usage_summary) {
          setUsageSummary({
            turn: bootstrap.usage_summary.turn ?? {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
            },
            session: bootstrap.usage_summary.session,
            context_window: bootstrap.usage_summary.context_window,
            context_tokens: bootstrap.usage_summary.context_tokens,
          })
        }

        if (bootstrap.active_run && isActiveRunReconnectable(bootstrap.active_run.status)) {
          const activeRun = bootstrap.active_run
          const myStreamToken = ++streamTokenRef.current
          const controller = new AbortController()
          abortRef.current = controller
          activeRunIdRef.current = activeRun.run_id
          setIsStreaming(true)
          const assistantId = `reconnect-assistant-${activeRun.run_id}`
          void consumeEventStream(
            activeConversationId,
            assistantId,
            myStreamToken,
            streamRun(
              apiClient,
              activeConversationId,
              activeRun.run_id,
              activeRun.last_event_id ?? undefined,
              controller.signal,
            ),
          )
            .catch((err: unknown) => {
              if (
                streamTokenRef.current === myStreamToken &&
                (err as Error).name !== 'AbortError'
              ) {
                const msg = err instanceof Error ? err.message : 'Lost connection to active run'
                disconnectedRunIdRef.current = activeRun.run_id
                setStreamDisconnected(true)
                setStreamDisconnectedMessage(msg)
              }
            })
            .finally(() => {
              if (streamTokenRef.current === myStreamToken) {
                abortRef.current = null
                activeRunIdRef.current = null
                setIsStreaming(false)
                setStatusPhase(null)
                setLiveArtifactsVersion((v) => v + 1)
              }
            })
        }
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
  }, [apiClient, auth?.authenticated, auth?.deviceId, activeConversationId, consumeEventStream])

  const handleExpandTopic = useCallback(
    (topicId: string) => {
      if (!apiClient || !activeWorkspaceId) return
      if (fetchedTopicIdsRef.current.has(topicId)) return
      const targetWsId = activeWorkspaceId
      fetchedTopicIdsRef.current.add(topicId)
      setLoadingTopicIds((prev) => ({ ...prev, [topicId]: true }))
      void getTopic(apiClient, topicId)
        .then((detail) => {
          if (activeWorkspaceIdRef.current !== targetWsId) return
          setTopicConversations((prev) => ({
            ...prev,
            [topicId]: detail.conversations,
          }))
        })
        .catch(() => {
          if (activeWorkspaceIdRef.current === targetWsId) {
            fetchedTopicIdsRef.current.delete(topicId)
          }
        })
        .finally(() => {
          if (activeWorkspaceIdRef.current === targetWsId) {
            setLoadingTopicIds((prev) => ({ ...prev, [topicId]: false }))
          }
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
        if (targetConvId !== activeConvIdRef.current) return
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
        if (targetConvId === activeConvIdRef.current) {
          setStreamError(err instanceof Error ? err.message : 'Failed to load earlier messages')
        }
      })
      .finally(() => {
        loadingOlderRef.current = false
        if (targetConvId === activeConvIdRef.current) {
          setLoadingOlderMessages(false)
        }
      })
  }, [apiClient, activeConversationId, oldestSeq, hasOlderMessages])

  const syncSidebarFromServer = useCallback(async () => {
    if (!apiClient || !activeWorkspaceId || syncInFlightRef.current) return
    const targetWsId = activeWorkspaceId
    syncInFlightRef.current = true
    try {
      const [freshConvs, topicsResult] = await Promise.all([
        listConversations(apiClient),
        listTopics(apiClient)
          .then((r) => ({ ok: true as const, items: r.items }))
          .catch(() => ({ ok: false as const, items: [] as Topic[] })),
      ])
      if (activeWorkspaceIdRef.current !== targetWsId) return
      const prevById = new Map(conversationsRef.current.map((c) => [c.id, c]))
      const newlyUnread: string[] = []
      for (const c of freshConvs) {
        const old = prevById.get(c.id)
        if (old && c.updated_at !== old.updated_at && c.id !== activeConvIdRef.current) {
          newlyUnread.push(c.id)
        }
      }
      setConversations(freshConvs)
      if (newlyUnread.length > 0) {
        setUnreadConversationIds((u) => {
          const next = { ...u }
          for (const id of newlyUnread) next[id] = true
          return next
        })
      }
      if (topicsResult.ok) {
        setTopics(topicsResult.items)
      }
    } catch {
      // Ignore transient background sync errors
    } finally {
      syncInFlightRef.current = false
    }
  }, [apiClient, activeWorkspaceId])

  // Real-time multi-device sync via userEventStream + window focus refresh.
  useEffect(() => {
    if (!apiClient || !auth?.authenticated || !activeWorkspaceId) return
    const ac = new AbortController()
    let backoff = 1000

    const run = async () => {
      while (!ac.signal.aborted) {
        let cleanEnd = false
        try {
          for await (const ev of streamUserEvents(apiClient, { signal: ac.signal })) {
            if (ac.signal.aborted) return
            backoff = 1000
            void syncSidebarFromServer()
            void apiClient
              .fetchRaw(
                `/api/v1/user/events/${encodeURIComponent(ev.id)}/read`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' } },
                { skipWorkspaceRewrite: true },
              )
              .catch(() => {})
          }
          cleanEnd = true
        } catch {
          if (ac.signal.aborted) return
        }
        if (ac.signal.aborted) return
        if (cleanEnd) backoff = 1000
        await new Promise((r) => window.setTimeout(r, backoff))
        backoff = Math.min(backoff * 2, 30000)
      }
    }

    void run()
    const onFocus = () => {
      void syncSidebarFromServer()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      ac.abort()
      window.removeEventListener('focus', onFocus)
    }
  }, [apiClient, auth?.authenticated, activeWorkspaceId, syncSidebarFromServer])

  // Desktop keyboard shortcuts: Cmd/Ctrl+N (new chat), Cmd/Ctrl+K (search), Cmd/Ctrl+, (settings), Cmd/Ctrl+B (sidebar).
  const newChatRef = useRef<() => Promise<void>>(async () => {})
  const quickEntrySendRef = useRef<(payload: QuickEntrySubmitEvent) => Promise<void>>(
    async () => {},
  )
  const quickEntryInFlightRef = useRef(false)
  const pendingQuickEntryRef = useRef<QuickEntrySubmitEvent[]>([])
  const pendingNewChatRef = useRef(false)
  const mentionSeqRef = useRef(0)
  const isWorkspaceReadyRef = useRef(false)
  const [externalMentionRef, setExternalMentionRef] = useState<{
    seq: number
    ref: { id: string; kind: 'file'; label: string; detail: string; value: string }
  } | null>(null)
  const isAuthedRef = useRef(false)
  useEffect(() => {
    isAuthedRef.current = Boolean(auth?.authenticated)
  }, [auth?.authenticated])
  useEffect(() => {
    modalOpenRef.current = settingsOpen || searchOpen || onboardingOpen
  }, [settingsOpen, searchOpen, onboardingOpen])
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isAuthedRef.current) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'n' && !e.shiftKey) {
        if (modalOpenRef.current) return
        e.preventDefault()
        newChatRef.current()
      } else if (key === 'k' && !e.shiftKey) {
        if (settingsOpen || onboardingOpen) return
        e.preventDefault()
        setSearchOpen((v) => !v)
      } else if (key === ',' && !e.shiftKey) {
        if (searchOpen || onboardingOpen) return
        e.preventDefault()
        setSettingsOpen((v) => !v)
      } else if (key === 'b' && !e.shiftKey) {
        if (modalOpenRef.current) return
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, searchOpen, onboardingOpen])

  const handleRespondLocalApproval = useCallback(
    (requestId: string, decision: LocalApprovalDecision) => {
      setLocalApprovalQueue((prev) => prev.filter((r) => r.requestId !== requestId))
      void bridge.bridge.respondLocalApproval(requestId, decision).catch(() => {})
    },
    [bridge.bridge],
  )

  const handleAlwaysAllowLocalApproval = useCallback(
    (
      requestId: string,
      suggestion: { kind: 'shell_prefix' | 'fs_path' | 'browser_domain'; pattern: string },
    ) => {
      void bridge.policy
        ?.addAllowRule(suggestion)
        .catch(() => {})
        .finally(() => {
          handleRespondLocalApproval(requestId, 'approve_once')
        })
    },
    [bridge.policy, handleRespondLocalApproval],
  )

  useEffect(() => {
    void bridge.powerBlocker?.setActiveRun(isStreaming).catch(() => {})
  }, [bridge.powerBlocker, isStreaming])

  useEffect(() => {
    const unsubNewChat = bridge.app?.onNewChat(() => {
      if (isWorkspaceReadyRef.current) {
        newChatRef.current()
      } else {
        pendingNewChatRef.current = true
      }
    })
    const unsubSettings = bridge.app?.onOpenSettings(() => {
      setSettingsOpen(true)
    })
    const unsubQuickEntry = bridge.app?.onQuickEntrySubmit?.((payload) => {
      if (!payload?.prompt?.trim()) return
      if (isWorkspaceReadyRef.current) {
        quickEntrySendRef.current(payload)
      } else {
        pendingQuickEntryRef.current.push(payload)
      }
    })
    void bridge.app?.markRendererReady?.().catch(() => {})
    return () => {
      unsubNewChat?.()
      unsubSettings?.()
      unsubQuickEntry?.()
    }
  }, [bridge.app])

  useEffect(() => {
    activeWorkspaceIdRef.current = activeWorkspaceId
    const ready = Boolean(
      apiClient && auth?.authenticated && auth.profileId === activeProfileKey && activeWorkspaceId,
    )
    isWorkspaceReadyRef.current = ready
    if (!ready) return
    const runNewChat = pendingNewChatRef.current
    const queued = pendingQuickEntryRef.current.splice(0)
    pendingNewChatRef.current = false
    if (!runNewChat && queued.length === 0) return
    const drainWsId = activeWorkspaceId
    void (async () => {
      if (runNewChat && (queued.length === 0 || activeConvIdRef.current !== null)) {
        await newChatRef.current()
      }
      for (const payload of queued) {
        if (!isWorkspaceReadyRef.current || activeWorkspaceIdRef.current !== drainWsId) break
        await quickEntrySendRef.current(payload)
      }
    })()
  }, [apiClient, auth?.authenticated, auth?.profileId, activeProfileKey, activeWorkspaceId])

  const handleNewChat = async () => {
    if (!apiClient || !activeWorkspaceId) return
    abortActiveStream()
    clearConversationTransientState()
    const myToken = ++streamTokenRef.current
    try {
      const created = await createConversation(apiClient, '')
      if (
        streamTokenRef.current !== myToken ||
        activeWorkspaceIdRef.current !== activeWorkspaceId
      ) {
        return
      }
      skipBootstrapForConvRef.current = created.id
      activeConvIdRef.current = created.id
      setConversations((prev) => [created, ...prev])
      setActiveConversationId(created.id)
      setMessages([])
      setOldestSeq(null)
      setHasOlderMessages(false)
      const preferred =
        settings.defaultExecutionTarget === 'desktop_device' && auth?.deviceId
          ? 'desktop_device'
          : 'cloud_sandbox'
      setExecutionTarget(preferred)
    } catch (err) {
      if (streamTokenRef.current === myToken) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create conversation')
      }
    }
  }
  newChatRef.current = async () => {
    await handleNewChat()
  }

  const handleNewTopicChat = async (topicId: string) => {
    if (!apiClient || !activeWorkspaceId) return
    abortActiveStream()
    clearConversationTransientState()
    const myToken = ++streamTokenRef.current
    try {
      const res = await createTopicConversation(apiClient, topicId, '')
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
      const preferred =
        settings.defaultExecutionTarget === 'desktop_device' && auth?.deviceId
          ? 'desktop_device'
          : 'cloud_sandbox'
      setExecutionTarget(preferred)
    } catch (err) {
      if (streamTokenRef.current === myToken) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create topic conversation')
      }
    }
  }

  const slashCommands = useMemo(
    () => buildSlashCommandItems(workspaceSkills, workspaceMcpConnectors),
    [workspaceSkills, workspaceMcpConnectors],
  )

  const handleAttachFiles = useCallback(
    async (files: File[]) => {
      if (!apiClient || !activeWorkspaceId || files.length === 0) return
      const targetWsId = activeWorkspaceId
      let convId = activeConvIdRef.current
      if (!convId) {
        if (!draftCreatePromiseRef.current) {
          draftCreatePromiseRef.current = createConversation(apiClient, '', { draft: true })
            .then((created) => {
              if (activeWorkspaceIdRef.current !== targetWsId || activeConvIdRef.current !== null) {
                return null
              }
              skipBootstrapForConvRef.current = created.id
              activeConvIdRef.current = created.id
              setConversations((prev) => [created, ...prev])
              setActiveConversationId(created.id)
              return created.id
            })
            .catch((err: unknown) => {
              setStreamError(err instanceof Error ? err.message : 'Failed to create conversation')
              return null
            })
            .finally(() => {
              draftCreatePromiseRef.current = null
            })
        }
        convId = await draftCreatePromiseRef.current
        if (!convId || activeWorkspaceIdRef.current !== targetWsId) return
      }

      const targetConvId = convId
      for (const file of files) {
        if (activeConvIdRef.current !== targetConvId) break
        const localId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const isImage = file.type.startsWith('image/')
        const previewUrl = isImage ? URL.createObjectURL(file) : null
        const ac = new AbortController()
        uploadControllersRef.current.set(localId, ac)
        setPendingAttachments((prev) => [
          ...prev,
          {
            localId,
            filename: file.name || 'attachment',
            sizeBytes: file.size,
            isImage,
            previewUrl,
            progress: 0,
            status: 'uploading',
          },
        ])

        void uploadAttachment(
          apiClient,
          targetConvId,
          file,
          (fraction) => {
            if (activeConvIdRef.current !== targetConvId) return
            setPendingAttachments((prev) =>
              prev.map((it) => (it.localId === localId ? { ...it, progress: fraction } : it)),
            )
          },
          ac.signal,
        )
          .then((dto) => {
            uploadControllersRef.current.delete(localId)
            if (activeConvIdRef.current !== targetConvId) return
            setPendingAttachments((prev) =>
              prev.map((it) =>
                it.localId === localId ? { ...it, status: 'ready', progress: 1, dto } : it,
              ),
            )
          })
          .catch((err: unknown) => {
            uploadControllersRef.current.delete(localId)
            if ((err as Error).name === 'AbortError' || activeConvIdRef.current !== targetConvId) {
              return
            }
            setPendingAttachments((prev) =>
              prev.map((it) =>
                it.localId === localId
                  ? {
                      ...it,
                      status: 'error',
                      error: err instanceof Error ? err.message : 'Upload failed',
                    }
                  : it,
              ),
            )
          })
      }
    },
    [apiClient, activeWorkspaceId],
  )

  const handleRemoveAttachment = useCallback(
    (localId: string) => {
      const ac = uploadControllersRef.current.get(localId)
      if (ac) {
        ac.abort()
        uploadControllersRef.current.delete(localId)
      }
      const target = pendingAttachmentsRef.current.find((it) => it.localId === localId)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      if (target?.dto?.id && apiClient && activeConvIdRef.current) {
        void deleteAttachment(apiClient, activeConvIdRef.current, target.dto.id).catch(() => {})
      }
      setPendingAttachments((prev) => prev.filter((it) => it.localId !== localId))
    },
    [apiClient],
  )

  const handleCompactConversation = useCallback(async (): Promise<boolean> => {
    if (!apiClient || !activeConversationId || isStreaming) return false
    setStreamError(null)
    try {
      const res = await compactConversation(apiClient, activeConversationId)
      if (res.marker) {
        const marker = res.marker
        setMessages((prev) => [...prev, marker])
      }
      return true
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : 'Failed to compact conversation')
      return false
    }
  }, [apiClient, activeConversationId, isStreaming])

  const handleSend = async (
    content: string,
    extraAttachmentDtos: AttachmentDto[] = [],
  ): Promise<boolean> => {
    if (!apiClient || !activeWorkspaceId || sendingRef.current || pendingHitl) return false
    if (content.trim() === '/compact') {
      return handleCompactConversation()
    }
    const allReadyDtos = [
      ...pendingAttachments.filter((a) => a.status === 'ready' && a.dto?.id).map((a) => a.dto!),
      ...extraAttachmentDtos,
    ]
    const readyAttachmentIds = allReadyDtos.map((d) => d.id)
    const sentAttachmentMeta = allReadyDtos.map((d) => ({
      file_id: d.id,
      filename: d.filename,
      kind: d.kind,
      size_bytes: d.size_bytes,
      width: d.width,
      height: d.height,
      thumbnail_url: d.thumbnail_url,
      download_url: d.download_url,
    }))
    sendingRef.current = true
    const myStreamToken = ++streamTokenRef.current
    setStreamError(null)
    let convId = activeConvIdRef.current ?? activeConversationId
    try {
      if (!convId && draftCreatePromiseRef.current) {
        const draftId = await draftCreatePromiseRef.current
        if (streamTokenRef.current !== myStreamToken) {
          return false
        }
        convId = draftId ?? activeConvIdRef.current
      }
      if (!convId) {
        const created = await createConversation(apiClient, '')
        if (streamTokenRef.current !== myStreamToken) {
          return false
        }
        skipBootstrapForConvRef.current = created.id
        activeConvIdRef.current = created.id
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

    const userMetadata: Record<string, unknown> = {}
    if (sentAttachmentMeta.length > 0) userMetadata.attachments = sentAttachmentMeta
    if (activeConv?.is_group_chat && user) {
      userMetadata.sender_user_id = user.id
      userMetadata.sender_display_name = user.display_name || user.email || user.id
    }
    const userMsg: Message = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: [{ type: 'text', text: content }],
      timestamp: Math.floor(Date.now() / 1000),
      ...(Object.keys(userMetadata).length > 0 ? { metadata: userMetadata } : {}),
    }
    clearPendingAttachments()
    setStreamBanners(EMPTY_STREAM_BANNER_STATE)
    setStreamDisconnected(false)
    setStreamDisconnectedMessage(null)
    setRetryingConnection(false)
    disconnectedRunIdRef.current = null
    const assistantId = `local-assistant-${Date.now()}`
    const assistantPlaceholder: Message = {
      id: assistantId,
      role: 'assistant',
      content: [],
      timestamp: Math.floor(Date.now() / 1000),
    }
    const shouldGenerateTitle = !activeConv?.title || messages.length === 0
    setMessages((prev) => [...prev, userMsg, assistantPlaceholder])
    setIsStreaming(true)

    const controller = new AbortController()
    abortRef.current = controller
    activeRunIdRef.current = null

    if (shouldGenerateTitle && convId && content.trim()) {
      const targetConvId = convId
      void generateConversationTitle(apiClient, targetConvId, content)
        .then((updated) => {
          if (updated.title) {
            updateConversationTitleInState(targetConvId, updated.title)
          }
        })
        .catch(() => {})
    }

    let receivedAnyContent = false
    let receivedServerEvent = false
    try {
      const streamRes = await consumeEventStream(
        convId,
        assistantId,
        myStreamToken,
        streamMessages(
          apiClient,
          convId,
          content,
          readyAttachmentIds.length > 0 ? readyAttachmentIds : undefined,
          controller.signal,
          {
            model_key: selectedModelKey,
            reasoning: reasoningFromThinking(thinkingLevel),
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
        ),
      )
      receivedAnyContent = streamRes.receivedAnyContent
      receivedServerEvent = streamRes.receivedServerEvent
    } catch (err) {
      if (streamTokenRef.current === myStreamToken && (err as Error).name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : 'Failed to send message'
        if (activeRunIdRef.current) {
          disconnectedRunIdRef.current = activeRunIdRef.current
          setStreamDisconnected(true)
          setStreamDisconnectedMessage(msg)
        } else {
          setStreamError(msg)
        }
        if (!receivedAnyContent && !receivedServerEvent) {
          setMessages((prev) => prev.filter((m) => m.id !== assistantId && m.id !== userMsg.id))
        }
      }
    } finally {
      if (streamTokenRef.current === myStreamToken) {
        if (!receivedAnyContent && !receivedServerEvent) {
          setMessages((prev) => {
            const hasAssistant = prev.some((m) => m.id === assistantId)
            return hasAssistant ? prev : prev.filter((m) => m.id !== userMsg.id)
          })
        }
        sendingRef.current = false
        abortRef.current = null
        activeRunIdRef.current = null
        setIsStreaming(false)
        setStatusPhase(null)
        setLiveArtifactsVersion((v) => v + 1)
      }
    }
    return true
  }

  const reattachResumedRun = useCallback(
    (convId: string, runId: string | null) => {
      if (!apiClient || !runId || activeConvIdRef.current !== convId) return
      abortActiveStream()
      const myStreamToken = ++streamTokenRef.current
      const controller = new AbortController()
      abortRef.current = controller
      activeRunIdRef.current = runId
      setIsStreaming(true)
      const cursor = lastEventIdRef.current
      const assistantId = `resume-assistant-${runId}-${Date.now()}`
      void consumeEventStream(
        convId,
        assistantId,
        myStreamToken,
        streamRun(apiClient, convId, runId, cursor ?? undefined, controller.signal),
      )
        .catch((err: unknown) => {
          if (
            streamTokenRef.current === myStreamToken &&
            activeConvIdRef.current === convId &&
            (err as Error).name !== 'AbortError'
          ) {
            setStreamError(err instanceof Error ? err.message : 'Lost connection to resumed run')
          }
        })
        .finally(() => {
          if (streamTokenRef.current === myStreamToken) {
            abortRef.current = null
            activeRunIdRef.current = null
            setIsStreaming(false)
            setStatusPhase(null)
            setLiveArtifactsVersion((v) => v + 1)
          }
        })
    },
    [apiClient, abortActiveStream, consumeEventStream],
  )

  const handleStaleHitlRecovery = useCallback(
    (convId: string, questionId: string, err: unknown): boolean => {
      if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 409)) {
        return false
      }
      if (activeConvIdRef.current !== convId) return true
      setPendingHitl((prev) => (prev?.question_id === questionId ? null : prev))
      if (!apiClient) return true
      void getConversationBootstrap(apiClient, convId)
        .then(({ bootstrap }) => {
          if (!bootstrap || activeConvIdRef.current !== convId) return
          setMessages(normalizeHistoryMessages(convId, bootstrap.messages))
          setOldestSeq(bootstrap.oldest_seq ?? null)
          setHasOlderMessages(Boolean(bootstrap.has_more))
          setTodos(bootstrap.todos ?? [])
          setPendingHitl(bootstrap.pending_hitl ?? null)
          pausedRunIdRef.current = bootstrap.pending_hitl?.run_id ?? null
          lastEventIdRef.current = bootstrap.active_run?.last_event_id ?? null
        })
        .catch(() => {})
      return true
    },
    [apiClient],
  )

  const handleSubmitAskUser = useCallback(
    async (questionId: string, answers: Record<string, string | string[]>) => {
      if (!apiClient || !activeConversationId) return
      const targetConvId = activeConversationId
      try {
        const res = await submitAskUserAnswer(apiClient, targetConvId, questionId, answers)
        if (activeConvIdRef.current !== targetConvId) return
        const resumeRunId = res.run_id ?? pausedRunIdRef.current ?? pendingHitl?.run_id ?? null
        setPendingHitl((prev) => (prev?.question_id === questionId ? null : prev))
        if (resumeRunId) {
          reattachResumedRun(targetConvId, resumeRunId)
        }
      } catch (err) {
        if (!handleStaleHitlRecovery(targetConvId, questionId, err)) {
          throw err
        }
      }
    },
    [
      apiClient,
      activeConversationId,
      pendingHitl?.run_id,
      reattachResumedRun,
      handleStaleHitlRecovery,
    ],
  )

  const handleSubmitSandboxConfirm = useCallback(
    async (questionId: string, decision: 'approve' | 'deny', reason?: string) => {
      if (!apiClient || !activeConversationId) return
      const targetConvId = activeConversationId
      try {
        const res = await submitSandboxConfirm(
          apiClient,
          targetConvId,
          questionId,
          decision,
          reason,
        )
        if (activeConvIdRef.current !== targetConvId) return
        const resumeRunId = res.run_id ?? pausedRunIdRef.current ?? pendingHitl?.run_id ?? null
        setPendingHitl((prev) => (prev?.question_id === questionId ? null : prev))
        if (resumeRunId) {
          reattachResumedRun(targetConvId, resumeRunId)
        }
      } catch (err) {
        if (!handleStaleHitlRecovery(targetConvId, questionId, err)) {
          throw err
        }
      }
    },
    [
      apiClient,
      activeConversationId,
      pendingHitl?.run_id,
      reattachResumedRun,
      handleStaleHitlRecovery,
    ],
  )

  const handleCreateTopic = useCallback(
    async (title: string) => {
      if (!apiClient || !activeWorkspaceId) return
      try {
        const res = await createTopic(apiClient, { title })
        setTopics((prev) => [res.topic, ...prev])
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to create topic')
      }
    },
    [apiClient, activeWorkspaceId],
  )

  const handleRenameConversation = useCallback(
    async (convId: string, title: string) => {
      if (!apiClient) return
      try {
        const updated = await renameConversation(apiClient, convId, title)
        updateConversationTitleInState(convId, updated.title)
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to rename conversation')
      }
    },
    [apiClient, updateConversationTitleInState],
  )

  const handleTogglePinConversation = useCallback(
    async (convId: string, isPinned: boolean) => {
      if (!apiClient) return
      try {
        const updated = await setPinConversation(apiClient, convId, isPinned)
        setConversations((prev) => prev.map((c) => (c.id === convId ? updated : c)))
        setTopicConversations((prev) => {
          const next: Record<string, Conversation[]> = {}
          for (const [tid, list] of Object.entries(prev)) {
            next[tid] = list.map((c) => (c.id === convId ? updated : c))
          }
          return next
        })
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to pin conversation')
      }
    },
    [apiClient],
  )

  const handleDeleteConversation = useCallback(
    async (convId: string) => {
      if (!apiClient) return
      try {
        await deleteConversation(apiClient, convId)
        setConversations((prev) => prev.filter((c) => c.id !== convId))
        setTopicConversations((prev) => {
          const next: Record<string, Conversation[]> = {}
          for (const [tid, list] of Object.entries(prev)) {
            next[tid] = list.filter((c) => c.id !== convId)
          }
          return next
        })
        if (activeConversationId === convId) {
          abortActiveStream()
          clearConversationTransientState()
          setActiveConversationId(null)
          setMessages([])
        }
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to delete conversation')
      }
    },
    [apiClient, activeConversationId, abortActiveStream, clearConversationTransientState],
  )

  const handleForkRun = useCallback(
    async (runId: string) => {
      if (!apiClient || !activeConversationId) return
      try {
        const forked = await forkConversation(apiClient, activeConversationId, runId)
        abortActiveStream()
        clearConversationTransientState()
        setMessages([])
        setOldestSeq(null)
        setHasOlderMessages(false)
        setConversations((prev) => [forked, ...prev.filter((c) => c.id !== forked.id)])
        setActiveConversationId(forked.id)
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to fork conversation')
      }
    },
    [apiClient, activeConversationId, abortActiveStream, clearConversationTransientState],
  )

  const handleRenameTopic = useCallback(
    async (topicId: string, title: string) => {
      if (!apiClient) return
      try {
        const res = await updateTopic(apiClient, topicId, { title })
        setTopics((prev) => prev.map((t) => (t.id === topicId ? res.topic : t)))
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to rename topic')
      }
    },
    [apiClient],
  )

  const handleTogglePinTopic = useCallback(
    async (topicId: string, isPinned: boolean) => {
      if (!apiClient) return
      try {
        const res = await setTopicPin(apiClient, topicId, isPinned)
        setTopics((prev) => prev.map((t) => (t.id === topicId ? res.topic : t)))
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to pin topic')
      }
    },
    [apiClient],
  )

  const handleDeleteTopic = useCallback(
    async (topicId: string) => {
      if (!apiClient) return
      try {
        await deleteTopic(apiClient, topicId)
        const removedConvIds = new Set(
          conversationsRef.current.filter((c) => c.topic_id === topicId).map((c) => c.id),
        )
        setTopics((prev) => prev.filter((t) => t.id !== topicId))
        setConversations((prev) => prev.filter((c) => c.topic_id !== topicId))
        setTopicConversations((prev) => {
          const next = { ...prev }
          delete next[topicId]
          return next
        })
        if (activeConvIdRef.current && removedConvIds.has(activeConvIdRef.current)) {
          abortActiveStream()
          clearConversationTransientState()
          setActiveConversationId(null)
          setMessages([])
        }
      } catch (err) {
        setStreamError(err instanceof Error ? err.message : 'Failed to archive topic')
      }
    },
    [apiClient, abortActiveStream, clearConversationTransientState],
  )

  const handleSelectConversation = useCallback(
    (convId: string) => {
      if (convId === activeConversationId) return
      abortActiveStream()
      clearConversationTransientState()
      setMessages([])
      setOldestSeq(null)
      setHasOlderMessages(false)
      setUnreadConversationIds((prev) => {
        if (!prev[convId]) return prev
        const next = { ...prev }
        delete next[convId]
        return next
      })
      setActiveConversationId(convId)
    },
    [activeConversationId, abortActiveStream, clearConversationTransientState],
  )

  useEffect(() => {
    if (!bridge.updater) return
    void bridge.updater
      .getState()
      .then(setUpdateState)
      .catch(() => {})
    return bridge.updater.onStateChanged(setUpdateState)
  }, [bridge])

  useEffect(() => {
    if (!isStreaming && updateState.deferredForActiveRun) {
      void bridge.updater?.notifyActiveRunsIdle?.().catch(() => {})
    }
  }, [bridge, isStreaming, updateState.deferredForActiveRun])

  const dispatchSteer = useCallback(
    async (steerId: string, content: string): Promise<boolean> => {
      if (!apiClient || !activeConversationId || !content.trim()) return false
      try {
        const res = await steerRun(apiClient, activeConversationId, content, steerId)
        if (res.status === 'injected') {
          setPendingSteers((prev) => markSteerSent(prev, { id: steerId, content }))
          return true
        }
        if (
          res.status === 'queued' ||
          res.status === 'steered' ||
          res.status === 'published' ||
          res.status === 'dispatched'
        ) {
          setPendingSteers((prev) =>
            prev.map((item) =>
              item.id === steerId ? { ...item, status: 'queued', error: undefined } : item,
            ),
          )
          return true
        }
        const reason =
          res.status === 'no_active_run'
            ? te(settings.locale, 'steerNoActiveRun')
            : `Steer ${res.status}`
        setPendingSteers((prev) => markSteerError(prev, steerId, reason))
        return false
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Steer failed'
        setPendingSteers((prev) => markSteerError(prev, steerId, msg))
        return false
      }
    },
    [apiClient, activeConversationId, settings.locale],
  )

  const handleSteer = useCallback(
    async (content: string): Promise<boolean> => {
      if (!apiClient || !activeConversationId || !content.trim()) return false
      const steerId = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setPendingSteers((prev) =>
        markSteerSending(enqueueSteer(prev, content, { id: steerId }), steerId),
      )
      return dispatchSteer(steerId, content)
    },
    [apiClient, activeConversationId, dispatchSteer],
  )

  const handleRetrySteer = useCallback(
    (steerId: string) => {
      const target = pendingSteers.find((item) => item.id === steerId)
      if (!target) return
      setPendingSteers((prev) => markSteerSending(prev, steerId))
      void dispatchSteer(steerId, target.content)
    },
    [pendingSteers, dispatchSteer],
  )

  const handleCancelSteer = useCallback(
    (steerId: string) => {
      const targetConvId = activeConversationId
      const removed = pendingSteers.find((item) => item.id === steerId)
      if (!removed) return
      setPendingSteers((prev) => removeSteer(prev, steerId))
      if (!apiClient || !targetConvId || removed.status === 'error') return
      void cancelSteer(apiClient, targetConvId, steerId)
        .then((res) => {
          if (activeConvIdRef.current !== targetConvId) return
          if (res.status === 'injected') {
            setPendingSteers((prev) => removeSteer(prev, steerId))
          }
        })
        .catch(() => {
          if (activeConvIdRef.current !== targetConvId) return
          setPendingSteers((prev) =>
            prev.some((item) => item.id === steerId) ? prev : [...prev, removed],
          )
        })
    },
    [apiClient, activeConversationId, pendingSteers],
  )

  const handleRefreshGuiStatus = useCallback(() => {
    void bridge.bridge.refreshGuiStatus().catch(() => {})
  }, [bridge])

  const handleRetryConnection = useCallback(() => {
    const runId = disconnectedRunIdRef.current
    if (!apiClient || !activeConversationId || !runId || retryingConnection) return
    const targetConvId = activeConversationId
    setRetryingConnection(true)
    setStreamDisconnected(false)
    setStreamDisconnectedMessage(null)
    const myStreamToken = ++streamTokenRef.current
    const controller = new AbortController()
    abortRef.current = controller
    activeRunIdRef.current = runId
    setIsStreaming(true)
    const assistantId = `reconnect-assistant-${runId}-${Date.now()}`
    void consumeEventStream(
      targetConvId,
      assistantId,
      myStreamToken,
      streamRun(
        apiClient,
        targetConvId,
        runId,
        lastEventIdRef.current ?? undefined,
        controller.signal,
      ),
    )
      .catch((err: unknown) => {
        if (streamTokenRef.current !== myStreamToken || (err as Error).name === 'AbortError') {
          return
        }
        // Run already completed on the server while disconnected: hydrate final transcript.
        if (err instanceof ApiError && err.status === 404) {
          return getConversationBootstrap(apiClient, targetConvId)
            .then(({ bootstrap }) => {
              if (
                !bootstrap ||
                streamTokenRef.current !== myStreamToken ||
                activeConvIdRef.current !== targetConvId
              ) {
                return
              }
              disconnectedRunIdRef.current = null
              setMessages(normalizeHistoryMessages(targetConvId, bootstrap.messages))
              setOldestSeq(bootstrap.oldest_seq ?? null)
              setHasOlderMessages(Boolean(bootstrap.has_more))
              lastEventIdRef.current = bootstrap.active_run?.last_event_id ?? null
              setPendingHitl(bootstrap.pending_hitl ?? null)
              pausedRunIdRef.current = bootstrap.pending_hitl?.run_id ?? null
              setTodos(bootstrap.todos ?? [])
              setPendingSteers(
                (bootstrap.pending_steers ?? []).map((s) => ({
                  id: s.steer_id,
                  content: s.content,
                  createdAt: Date.parse(s.created_at) || Date.now(),
                  status: s.state === 'failed' ? 'error' : 'queued',
                })),
              )
              if (bootstrap.usage_summary) {
                setUsageSummary({
                  turn: bootstrap.usage_summary.turn ?? {
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                  },
                  session: bootstrap.usage_summary.session,
                  context_window: bootstrap.usage_summary.context_window,
                  context_tokens: bootstrap.usage_summary.context_tokens,
                })
              }
              setStreamDisconnected(false)
              setStreamDisconnectedMessage(null)
            })
            .catch((bootErr: unknown) => {
              if (
                streamTokenRef.current !== myStreamToken ||
                activeConvIdRef.current !== targetConvId
              ) {
                return
              }
              setStreamDisconnected(true)
              setStreamDisconnectedMessage(
                bootErr instanceof Error ? bootErr.message : 'Failed to sync conversation',
              )
            })
        }
        setStreamDisconnected(true)
        setStreamDisconnectedMessage(
          err instanceof Error ? err.message : 'Lost connection to active run',
        )
      })
      .finally(() => {
        if (streamTokenRef.current === myStreamToken) {
          abortRef.current = null
          activeRunIdRef.current = null
          setIsStreaming(false)
          setRetryingConnection(false)
          setStatusPhase(null)
          setLiveArtifactsVersion((v) => v + 1)
        }
      })
  }, [apiClient, activeConversationId, retryingConnection, consumeEventStream])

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

  quickEntrySendRef.current = async (payload: QuickEntrySubmitEvent) => {
    const text = payload.prompt.trim()
    if (!text) return
    if (sendingRef.current || pendingHitl || quickEntryInFlightRef.current) return
    if (!payload.screenThumbnailDataUrl || !apiClient || !activeWorkspaceId) {
      await handleSend(text)
      return
    }
    quickEntryInFlightRef.current = true
    const targetWsId = activeWorkspaceId
    const initialConvId = activeConvIdRef.current ?? activeConversationId
    let expectedConvId = initialConvId
    const dataUrl = payload.screenThumbnailDataUrl
    try {
      const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl)
      if (!match) {
        await handleSend(text)
        return
      }
      const mime = match[1] || 'image/png'
      const binary = atob(match[2])
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i)
      }
      const file = new File([bytes], 'quick-entry-screen.png', { type: mime })
      let convId = initialConvId
      if (!convId && draftCreatePromiseRef.current) {
        convId = (await draftCreatePromiseRef.current) ?? activeConvIdRef.current
        expectedConvId = convId
      }
      if (activeWorkspaceIdRef.current !== targetWsId) return
      if (!convId) {
        const created = await createConversation(apiClient, '')
        if (
          activeWorkspaceIdRef.current !== targetWsId ||
          activeConvIdRef.current !== initialConvId
        ) {
          return
        }
        skipBootstrapForConvRef.current = created.id
        activeConvIdRef.current = created.id
        setConversations((prev) => [created, ...prev])
        setActiveConversationId(created.id)
        convId = created.id
        expectedConvId = created.id
      }
      const dto = await uploadAttachment(apiClient, convId, file)
      if (activeWorkspaceIdRef.current !== targetWsId || activeConvIdRef.current !== convId) {
        void deleteAttachment(apiClient, convId, dto.id).catch(() => {})
        return
      }
      const sent = await handleSend(text, [dto])
      if (!sent) {
        void deleteAttachment(apiClient, convId, dto.id).catch(() => {})
      }
    } catch {
      if (
        activeWorkspaceIdRef.current === targetWsId &&
        (activeConvIdRef.current ?? activeConversationId) === expectedConvId
      ) {
        await handleSend(text)
      }
    } finally {
      quickEntryInFlightRef.current = false
    }
  }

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

  const handleRespondBrowserPairing = useCallback(
    (requestId: string, approved: boolean) => {
      resolvedPairingIdsRef.current.add(requestId)
      setBrowserPairingQueue((prev) => prev.filter((r) => r.requestId !== requestId))
      void bridge.bridge.respondBrowserPairing?.(requestId, approved).catch(() => {})
    },
    [bridge],
  )

  const localApprovalOverlay =
    localApprovalQueue.length > 0 ? (
      <LocalApprovalCard
        request={localApprovalQueue[0]}
        locale={settings.locale}
        onRespond={handleRespondLocalApproval}
        onAlwaysAllow={bridge.policy ? handleAlwaysAllowLocalApproval : undefined}
      />
    ) : null

  const activeBrowserPairing = browserPairingQueue[0] ?? null
  const isZh = settings.locale === 'zh'
  const browserPairingOverlay = activeBrowserPairing ? (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-5 text-card-foreground shadow-xl">
        <div className="text-sm font-semibold">
          {isZh ? '配对浏览器扩展' : 'Pair Browser Extension'}
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          {isZh
            ? '请核对浏览器中 CubePlex Browser Relay 弹窗显示的 6 位配对码，确认后允许连接。'
            : 'Confirm the 6-digit code shown in your CubePlex Browser Relay popup to connect.'}
        </p>
        <div className="mt-4 rounded-lg border border-border bg-muted/40 px-4 py-3 text-center">
          <div className="font-mono text-2xl font-bold tracking-[0.25em] text-foreground">
            {activeBrowserPairing.code}
          </div>
          <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
            {activeBrowserPairing.origin}
          </div>
        </div>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => handleRespondBrowserPairing(activeBrowserPairing.requestId, false)}
            className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            {isZh ? '拒绝' : 'Deny'}
          </button>
          <button
            type="button"
            onClick={() => handleRespondBrowserPairing(activeBrowserPairing.requestId, true)}
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {isZh ? '允许连接' : 'Allow'}
          </button>
        </div>
      </div>
    </div>
  ) : null

  if (bootstrapError) {
    return (
      <>
        <div className="flex h-full items-center justify-center bg-background p-6 text-xs text-destructive">
          {bootstrapError}
        </div>
        {localApprovalOverlay}
        {browserPairingOverlay}
      </>
    )
  }

  if (!auth || !activeProfile) {
    return (
      <>
        <div className="flex h-full items-center justify-center bg-background text-xs text-muted-foreground">
          Loading CubePlex Desktop…
        </div>
        {localApprovalOverlay}
        {browserPairingOverlay}
      </>
    )
  }

  if (!auth.authenticated) {
    return (
      <>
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
        {localApprovalOverlay}
        {browserPairingOverlay}
      </>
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
          clearConversationTransientState()
          setActiveWorkspaceId(wsId)
          setActiveConversationId(null)
          setConversations([])
          setTopics([])
          setTopicConversations({})
          setModelPresets([])
          setSelectedModelKey(null)
          setThinkingLevel('default')
          setWorkspaceSkills([])
          setWorkspaceMcpConnectors([])
          setUnreadConversationIds({})
          setMessages([])
          setOldestSeq(null)
          setHasOlderMessages(false)
        }}
        topics={topics}
        topicConversations={topicConversations}
        loadingTopicIds={loadingTopicIds}
        conversations={conversations}
        loadingConversations={loadingConversations}
        activeConversationId={activeConversationId}
        onSelectConversation={handleSelectConversation}
        onExpandTopic={handleExpandTopic}
        onNewChat={() => void handleNewChat()}
        onNewTopicChat={(topicId) => void handleNewTopicChat(topicId)}
        onCreateTopic={handleCreateTopic}
        onRenameConversation={handleRenameConversation}
        onTogglePinConversation={handleTogglePinConversation}
        onDeleteConversation={handleDeleteConversation}
        onRenameTopic={handleRenameTopic}
        onTogglePinTopic={handleTogglePinTopic}
        onDeleteTopic={handleDeleteTopic}
        onOpenSearch={() => setSearchOpen(true)}
        streamingConversationId={isStreaming ? activeConversationId : null}
        unreadConversationIds={unreadConversationIds}
        onOpenArtifacts={() => {
          setRightPanelTab('artifacts')
          setRightPanelOpen(true)
        }}
        user={user}
        activeProfile={activeProfile}
        apiClient={apiClient}
        locale={settings.locale}
        platform={bridge.platform}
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
        workspaceId={activeWorkspaceId}
        conversationId={activeConversationId}
        title={activeConv?.title || t(settings.locale, 'newConversation')}
        messages={messages}
        loadingMessages={loadingMessages}
        hasOlderMessages={hasOlderMessages}
        loadingOlderMessages={loadingOlderMessages}
        onLoadEarlier={handleLoadEarlier}
        isStreaming={isStreaming}
        statusPhase={statusPhase}
        pendingHitl={pendingHitl}
        onSubmitAskUser={handleSubmitAskUser}
        onSubmitSandboxConfirm={handleSubmitSandboxConfirm}
        todos={todos}
        usageSummary={usageSummary}
        modelPresets={modelPresets}
        selectedModelKey={selectedModelKey}
        onSelectModelKey={setSelectedModelKey}
        thinkingLevel={thinkingLevel}
        onChangeThinkingLevel={setThinkingLevel}
        slashCommands={slashCommands}
        pendingAttachments={pendingAttachments}
        onAttachFiles={handleAttachFiles}
        onRemoveAttachment={handleRemoveAttachment}
        baseUrl={activeProfile.baseUrl}
        apiClient={apiClient}
        locale={settings.locale}
        error={streamError}
        executionTarget={executionTarget}
        onChangeExecutionTarget={(next) => {
          setExecutionTarget(next)
          setSettings((prev) => ({ ...prev, defaultExecutionTarget: next }))
          void bridge.settings.update({ defaultExecutionTarget: next }).catch(() => {})
        }}
        approvalMode={approvalMode}
        onChangeApprovalMode={(mode) => {
          setApprovalMode(mode)
          void bridge.bridge.setApprovalMode(mode).catch(() => {})
        }}
        hasLocalDevice={Boolean(auth.deviceId)}
        platform={bridge.platform}
        rightPanelOpen={rightPanelOpen}
        onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
        activeCloudSandboxTab={
          rightPanelOpen && rightPanelTab === 'environment' ? cloudSandboxTab : null
        }
        onOpenCloudSandboxTab={(nextTab) => {
          if (rightPanelOpen && rightPanelTab === 'environment' && cloudSandboxTab === nextTab) {
            setRightPanelOpen(false)
            return
          }
          setCloudSandboxTab(nextTab)
          setRightPanelTab('environment')
          setRightPanelOpen(true)
        }}
        onSend={handleSend}
        onSteer={handleSteer}
        onCancelSteer={handleCancelSteer}
        onRetrySteer={handleRetrySteer}
        pendingSteers={pendingSteers}
        retryBanner={streamBanners.retry}
        failoverBanners={streamBanners.failovers}
        onDismissFailover={(id) =>
          setStreamBanners((prev) => ({
            ...prev,
            failovers: prev.failovers.filter((f) => f.id !== id),
          }))
        }
        streamDisconnected={streamDisconnected}
        streamDisconnectedMessage={streamDisconnectedMessage}
        onRetryConnection={handleRetryConnection}
        retryingConnection={retryingConnection}
        onStop={handleStop}
        onForkRun={activeConv?.is_group_chat ? undefined : handleForkRun}
        onOpenArtifact={(artifactId) => {
          setSelectedArtifactId(artifactId || null)
          setRightPanelTab('artifacts')
          setRightPanelOpen(true)
        }}
        onOpenBackgroundTasks={() => {
          setRightPanelTab('tasks')
          setRightPanelOpen(true)
        }}
        backgroundTasksCount={backgroundTasksCount}
        isGroupChat={Boolean(activeConv?.is_group_chat)}
        authorizedRoots={bridgeState.roots}
        authorizedTabs={bridgeState.browser.authorizedTabs}
        externalMentionRef={externalMentionRef}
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
          messages={messages}
          workspaceId={activeWorkspaceId}
          onAddRoot={() => void bridge.bridge.addRootDialog().catch(() => {})}
          onRemoveRoot={(id) => void bridge.bridge.removeRoot(id).catch(() => {})}
          onRevealPath={(targetPath) =>
            void bridge.shell.revealInFileManager(targetPath).catch((err: unknown) => {
              setStreamError(err instanceof Error ? err.message : 'Failed to reveal file')
            })
          }
          onOpenTerminal={(targetPath) =>
            void bridge.shell.openInTerminal?.(targetPath).catch((err: unknown) => {
              setStreamError(err instanceof Error ? err.message : 'Failed to open terminal')
            })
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
          onRefreshGuiStatus={handleRefreshGuiStatus}
          onOpenPrivacySettings={(pane) =>
            void bridge.bridge.openPrivacySettings(pane).catch(() => {})
          }
          platform={bridge.platform}
          apiClient={apiClient}
          baseUrl={activeProfile.baseUrl}
          conversationId={activeConversationId}
          artifactsRefreshKey={liveArtifactsVersion}
          selectedArtifactId={selectedArtifactId}
          backgroundTasksCount={backgroundTasksCount}
          onBackgroundTasksChanged={(tasks: BackgroundTask[]) => {
            const activeCount = tasks.filter(
              (task) =>
                task.state === 'starting' ||
                task.state === 'running' ||
                task.state === 'waiting_input',
            ).length
            setBackgroundTasksCount(activeCount)
          }}
          locale={settings.locale}
          onOpenExternalUrl={(url) => {
            void bridge.shell.openExternal(url).catch(() => {})
          }}
          onListDir={
            bridge.localFiles ? (dirPath) => bridge.localFiles!.listDir(dirPath) : undefined
          }
          onReadFilePreview={
            bridge.localFiles ? (filePath) => bridge.localFiles!.readPreview(filePath) : undefined
          }
          onMentionFile={(target) => {
            mentionSeqRef.current += 1
            setExternalMentionRef({
              seq: mentionSeqRef.current,
              ref: {
                id: `file:${target.path}`,
                kind: 'file',
                label: target.name,
                detail: target.relativePath || target.path,
                value: target.path,
              },
            })
          }}
          onRevertFile={
            bridge.checkpoints
              ? async (filePath) => {
                  await bridge.checkpoints!.revertFile(filePath)
                }
              : undefined
          }
          cloudSandboxTab={cloudSandboxTab}
          onChangeCloudSandboxTab={setCloudSandboxTab}
        />
      )}

      {localApprovalOverlay}
      {browserPairingOverlay}

      <ConversationSearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        apiClient={apiClient}
        locale={settings.locale}
        onSelectConversation={handleSelectConversation}
      />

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
        onShortcutsSynced={(shortcuts) => {
          setSettings((prev) => ({ ...prev, shortcuts }))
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
        platform={bridge.platform}
        approvalMode={approvalMode}
        onChangeApprovalMode={(mode) => {
          setApprovalMode(mode)
          void bridge.bridge.setApprovalMode(mode).catch(() => {})
        }}
        killSwitchActive={bridgeState.killSwitchActive}
        updateState={updateState}
        hasActiveRuns={isStreaming}
        onCheckForUpdates={() => void bridge.updater?.checkForUpdates().then(setUpdateState)}
        onDownloadUpdate={() => void bridge.updater?.downloadUpdate().then(setUpdateState)}
        onQuitAndInstall={() => void bridge.updater?.quitAndInstall({ hasActiveRuns: isStreaming })}
        onOpenOnboarding={() => setOnboardingOpen(true)}
      />

      <OnboardingModal
        open={onboardingOpen}
        platform={bridge.platform}
        locale={settings.locale}
        bridgeState={bridgeState}
        approvalMode={approvalMode}
        onAddRoot={() => void bridge.bridge.addRootDialog().catch(() => {})}
        onRemoveRoot={(id) => void bridge.bridge.removeRoot(id).catch(() => {})}
        onRefreshGuiStatus={handleRefreshGuiStatus}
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
