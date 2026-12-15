import type { DesktopLocale } from '@shared/types'

const EXTENDED_EN = {
  // RightPanel — header & environment switcher
  thisMac: 'This Mac',
  thisPc: 'This PC',
  cloudSandbox: 'Cloud Sandbox',
  cloudShort: 'Cloud',
  closePanel: 'Close panel',
  toggleWorkspacePanel: 'Toggle workspace panel',

  // RightPanel — Local Bridge & kill switch
  localBridge: 'Local Bridge',
  deviceLabel: 'Device',
  deviceUnpaired: 'unpaired',
  statusConnected: 'Connected',
  statusConnecting: 'Connecting',
  statusDisconnected: 'Disconnected',
  resumeLocalAccess: 'Resume Local Access',
  emergencyStop: 'Emergency Stop',

  // RightPanel — sub-tabs
  envTabFiles: 'Files',
  envTabBrowser: 'Browser',
  envTabComputer: 'Computer',
  envTabTerminal: 'Terminal',

  // RightPanel — Computer / GUI control
  desktopGuiControl: 'Desktop GUI Control',
  enabled: 'Enabled',
  disabled: 'Disabled',
  desktopGuiDesc:
    'Uses background accessibility automation by default without stealing your mouse cursor or window focus.',
  guiHelperReady: 'ready',
  guiHelperNotFound: 'not found',
  refreshStatus: 'Refresh',
  macosPermissions: 'macOS Permissions',
  systemPermissions: 'System Permissions',
  permissionAccessibility: 'Accessibility',
  permissionScreenRecording: 'Screen Recording',
  openSettings: 'Open Settings',
  openSystemSettings: 'Open System Settings',

  // RightPanel — Browser relay
  extensionRelay: 'Extension Relay',
  relayWaiting: 'waiting',
  relayPort: 'Port',
  relayStarting: 'starting…',
  relayToken: 'Token',
  authorizedTabs: 'Authorized Tabs',
  authorizedBrowserTabs: 'Authorized Browser Tabs',
  noBrowserTabsAuthorized:
    'No browser tabs authorized. Pair the CubePlex Browser Relay extension and approve a tab to let agents inspect or interact with it.',
  disconnect: 'Disconnect',
  disconnectAll: 'Disconnect All',
  disconnectAllTabs: 'Disconnect All Tabs',

  // RightPanel — Files & Authorized Folders
  authorizedFolders: 'Authorized Folders',
  addFolder: 'Add Folder',
  removeItem: 'Remove',
  revealInFinder: 'Reveal in Finder',
  revealInExplorer: 'Reveal in Explorer',
  openInTerminal: 'Open in Terminal',
  noFoldersAuthorized: 'No folders authorized yet.',
  noFoldersAuthorizedDesc:
    'No folders authorized yet. Add a folder to let agents read, edit, and run commands inside it.',
  changedInThisTask: 'Changed in this task',
  noLocalFilesModified: 'No local files modified yet.',
  fileCreated: 'Created',
  fileModified: 'Modified',
  fileDeleted: 'Deleted',

  // RightPanel — Cloud Sandbox & Background Tasks
  backgroundTasks: 'Background Tasks',
  bgTasksRunning: 'Running',
  bgTasksCompleted: 'Completed',
  bgTasksStopped: 'Stopped',
  bgTasksEmpty: 'No background tasks yet.',
  bgTaskStop: 'Stop',
  bgTasksStopAll: 'Stop All',
  bgTaskViewOutput: 'View output',
  bgTaskHideOutput: 'Hide output',
  cloudNoActiveSandbox: 'No active cloud sandbox for this conversation yet.',
  cloudOpenLiveBrowser: 'Open Live Browser',
  cloudOpenTerminal: 'Open Interactive Terminal',

  // OnboardingModal
  onboardingTitle: 'Set up CubePlex Desktop',
  onboardingStepLabel: 'Step',
  onboardingOfLabel: 'of',
  onboardingLocalFolders: 'Local Folders',
  onboardingBrowserControl: 'Browser Control',
  onboardingOsPermissions: 'OS Permissions',
  onboardingAuthorizeFoldersTitle: 'Authorize local folders (optional)',
  onboardingAuthorizeFoldersDescMac:
    'When you run a turn on This Mac, agents can only read, edit, or execute commands inside folders you explicitly allow. You can add or remove folders anytime from the right panel.',
  onboardingAuthorizeFoldersDescWin:
    'When you run a turn on This PC, agents can only read, edit, or execute commands inside folders you explicitly allow. You can add or remove folders anytime from the right panel.',
  onboardingNoFoldersDesc:
    'No folders added yet. Click Add Folder to grant access to a project directory, or skip to use Cloud Sandbox first.',
  onboardingBrowserControlDesc:
    'Pair the CubePlex Browser Relay extension to let agents inspect or interact with authorized browser tabs.',
  onboardingMacosPermissionsTitle: 'macOS System Permissions',
  onboardingMacosPermissionsDesc:
    'Grant Accessibility and Screen Recording permissions if you want agents to inspect or control desktop apps. Status refreshes automatically when you return.',
  onboardingWindowsPermissionsDesc:
    'CubePlex Desktop uses your standard Windows user session for local execution and optional desktop automation.',
  onboardingAccessibilityDesc: 'Allows background UI inspection and clicks without stealing focus.',
  onboardingScreenRecordingDesc:
    'Allows taking screenshots when visual context is needed for desktop tasks.',
  onboardingWindowsNoExtraToggles: 'No extra OS privacy toggles required',
  onboardingWindowsGuiHint:
    "GUI automation helper can be toggled later in the right panel's Computer tab.",
  onboardingSafetyTitle: 'Local execution safety & controls',
  onboardingSafetyDesc:
    'Choose how CubePlex asks for confirmation before modifying local files or running commands.',
  approvalAskTitle: 'Ask every time (Recommended)',
  approvalAskDesc: 'Prompt before each local write or shell command.',
  approvalTrustSessionTitle: 'Trust session (L1 auto-approved)',
  approvalTrustSessionDesc:
    'Auto-approve low-risk edits in authorized folders; still ask for higher risk.',
  approvalFullAutoTitle: 'Full Auto',
  approvalFullAutoDesc: 'Run local actions inside authorized folders without confirmation prompts.',
  onboardingKillSwitchHint:
    'Press the emergency stop shortcut at any time to immediately halt all local agent activity.',
  skipForNow: 'Skip for now',
  stepBack: 'Back',
  stepNext: 'Next',
  getStarted: 'Get Started',
  enterWorkbench: 'Enter Workbench',
  statusReady: 'Ready',
  statusNotConfigured: 'Not configured',
  permissionGranted: 'Granted',
  permissionNotGranted: 'Not granted',
  permissionUnknown: 'Unknown',

  // ComposerExtras & ChatWorkbench composer controls
  composerModel: 'Model',
  modelDefaultBadge: 'default',
  reasoningEffort: 'Reasoning Effort',
  composerSkillsAndTools: 'Skills & Tools',
  effortDefault: 'Default',
  effortOff: 'Off',
  effortOn: 'On',
  effortAuto: 'Auto',
  effortMinimal: 'Minimal',
  effortLow: 'Low',
  effortMedium: 'Medium',
  effortHigh: 'High',
  effortMax: 'Max',
  closeMenu: 'Close menu',
  uploadFailed: 'Failed',
  localBridgeTooltipReady: 'Run tools on this computer via Local Bridge',
  localBridgeTooltipUnpaired: 'Sign in and pair this device first',
  approvalModeLabel: 'Approval mode',
  approvalModeAsk: 'Ask',
  approvalModeTrustSession: 'Trust Session',
  approvalModeFullAuto: 'Full Auto',

  // Tool detail drawer
  toolInput: 'Input',
  toolOutput: 'Output',
  toolError: 'Error',
  toolOutputTruncated: '…(truncated)',

  // P0-1: Steer queue, Retry & Model failover
  steerQueued: 'Steer queued',
  steerSending: 'Sending steer…',
  steerCancel: 'Cancel steer',
  retryAction: 'Retry',
  retryingStatus: 'Retrying…',
  modelFailover: 'Model failover',
  streamDisconnected: 'Connection lost',

  // P0-2: Rich tool cards
  richCardSubagent: 'Subagent',
  richCardArtifactSaved: 'Artifact saved',
  richCardOpenInArtifacts: 'Open in Artifacts',
  richCardGeneratedImage: 'Generated image',
  richCardPresentedFile: 'Presented file',
  richCardWidgetPreview: 'Widget preview',
  richCardShowSource: 'Show source',
  richCardShowPreview: 'Show preview',

  // P1-4 & P1-5: Group chat, Share modal & Context mentions
  shareConversation: 'Share conversation',
  createShareLink: 'Create share link',
  copyLink: 'Copy link',
  linkCopied: 'Link copied',
  revokeLink: 'Revoke link',
  publicShareLink: 'Public share link',
  shareLinkDesc: 'Anyone with this link can view a read-only snapshot of this conversation.',
  groupMembers: 'Group members',
  memberCountLabel: 'Members',
  contextAddTitle: 'Add context',
  contextFolders: 'Folders',
  contextBrowserTabs: 'Browser Tabs',
  contextNoMatches: 'No matching context',

  // SettingsModal & P2-7/P2-8 Advanced Settings, Shortcuts, Security, Updates
  closeSettings: 'Close settings',
  deviceIdLabel: 'Device ID',
  versionLabel: 'Version',
  settingsTabGeneral: 'General',
  settingsTabShortcuts: 'Shortcuts',
  settingsTabSecurity: 'Security & Approvals',
  settingsTabUpdates: 'Updates',
  shortcutsTitle: 'Keyboard Shortcuts',
  shortcutEmergencyStop: 'Emergency Stop (Local Bridge)',
  shortcutNewChat: 'New Chat',
  shortcutSearch: 'Search Conversations',
  shortcutSettings: 'Open Settings',
  securityAndApprovals: 'Security & Approvals',
  approvalMatrixTitle: 'Approval Risk Levels',
  protectedPaths: 'Protected paths',
  protectedPathsDesc:
    'Sensitive system and credential paths are always blocked from local agent access.',
  notificationsLabel: 'Desktop notifications',
  desktopNotificationsDesc:
    'Show OS notifications when approvals are needed or background runs finish.',
  updatesTitle: 'Updates',
  checkForUpdates: 'Check for updates',
  checkingForUpdates: 'Checking for updates…',
  updateAvailable: 'Update available',
  downloadingUpdate: 'Downloading update…',
  updateDownloaded: 'Update ready to install',
  restartToUpdate: 'Restart to update',
  upToDate: 'Up to date',
  updateDeferredWhileRunning: 'Deferred while task running',
  updatesUnsupported: 'Auto-updates are unavailable in development builds.',
} as const

export type ExtendedMessageKey = keyof typeof EXTENDED_EN

const EXTENDED_ZH: Record<ExtendedMessageKey, string> = {
  // RightPanel — header & environment switcher
  thisMac: '此 Mac',
  thisPc: '此 PC',
  cloudSandbox: '云端沙箱',
  cloudShort: '云端',
  closePanel: '关闭面板',
  toggleWorkspacePanel: '切换工作区面板',

  // RightPanel — Local Bridge & kill switch
  localBridge: 'Local Bridge',
  deviceLabel: '设备',
  deviceUnpaired: '未配对',
  statusConnected: '已连接',
  statusConnecting: '连接中',
  statusDisconnected: '未连接',
  resumeLocalAccess: '恢复本地访问',
  emergencyStop: '紧急停止',

  // RightPanel — sub-tabs
  envTabFiles: '文件',
  envTabBrowser: '浏览器',
  envTabComputer: '桌面控制',
  envTabTerminal: '终端',

  // RightPanel — Computer / GUI control
  desktopGuiControl: '桌面 GUI 控制',
  enabled: '已启用',
  disabled: '已禁用',
  desktopGuiDesc: '默认使用后台辅助功能自动化，不会抢占你的鼠标光标或窗口焦点。',
  guiHelperReady: '就绪',
  guiHelperNotFound: '未找到',
  refreshStatus: '刷新状态',
  macosPermissions: 'macOS 权限',
  systemPermissions: '系统权限',
  permissionAccessibility: '辅助功能',
  permissionScreenRecording: '屏幕录制',
  openSettings: '打开设置',
  openSystemSettings: '打开系统设置',

  // RightPanel — Browser relay
  extensionRelay: '扩展中继',
  relayWaiting: '等待连接',
  relayPort: '端口',
  relayStarting: '启动中…',
  relayToken: '令牌',
  authorizedTabs: '已授权标签页',
  authorizedBrowserTabs: '已授权浏览器标签页',
  noBrowserTabsAuthorized:
    '暂无已授权的浏览器标签页。配对 CubePlex 浏览器中继扩展并批准标签页后，Agent 即可查看或操作该页面。',
  disconnect: '断开连接',
  disconnectAll: '全部断开',
  disconnectAllTabs: '断开全部标签页',

  // RightPanel — Files & Authorized Folders
  authorizedFolders: '已授权文件夹',
  addFolder: '添加文件夹',
  removeItem: '移除',
  revealInFinder: '在访达中显示',
  revealInExplorer: '在资源管理器中显示',
  openInTerminal: '在终端中打开',
  noFoldersAuthorized: '尚未授权任何文件夹。',
  noFoldersAuthorizedDesc:
    '尚未授权任何文件夹。添加文件夹后，Agent 即可在目录内读取、编辑文件并执行命令。',
  changedInThisTask: '本任务变更的文件',
  noLocalFilesModified: '尚未修改本地文件。',
  fileCreated: '新建',
  fileModified: '修改',
  fileDeleted: '删除',

  // RightPanel — Cloud Sandbox & Background Tasks
  backgroundTasks: '后台任务',
  bgTasksRunning: '运行中',
  bgTasksCompleted: '已完成',
  bgTasksStopped: '已停止',
  bgTasksEmpty: '暂无后台任务。',
  bgTaskStop: '停止',
  bgTasksStopAll: '全部停止',
  bgTaskViewOutput: '查看输出',
  bgTaskHideOutput: '收起输出',
  cloudNoActiveSandbox: '当前对话尚无活跃的云端沙箱。',
  cloudOpenLiveBrowser: '打开实时浏览器',
  cloudOpenTerminal: '打开交互式终端',

  // OnboardingModal
  onboardingTitle: '设置 CubePlex 桌面端',
  onboardingStepLabel: '第',
  onboardingOfLabel: '步，共',
  onboardingLocalFolders: '本地文件夹',
  onboardingBrowserControl: '浏览器控制',
  onboardingOsPermissions: '系统权限',
  onboardingAuthorizeFoldersTitle: '授权本地文件夹（可选）',
  onboardingAuthorizeFoldersDescMac:
    '在此 Mac 上执行轮次时，Agent 只能在你明确允许的文件夹内读取、编辑文件或执行命令。你随时可以在右侧面板增删文件夹。',
  onboardingAuthorizeFoldersDescWin:
    '在此 PC 上执行轮次时，Agent 只能在你明确允许的文件夹内读取、编辑文件或执行命令。你随时可以在右侧面板增删文件夹。',
  onboardingNoFoldersDesc:
    '尚未添加文件夹。点击「添加文件夹」以授权项目目录，或先跳过并使用云端沙箱。',
  onboardingBrowserControlDesc:
    '配对 CubePlex 浏览器中继扩展，允许 Agent 查看或操作已授权的浏览器标签页。',
  onboardingMacosPermissionsTitle: 'macOS 系统权限',
  onboardingMacosPermissionsDesc:
    '如需让 Agent 查看或控制桌面应用，请授予「辅助功能」和「屏幕录制」权限。返回应用时状态将自动刷新。',
  onboardingWindowsPermissionsDesc:
    'CubePlex 桌面端使用你当前的 Windows 用户会话执行本地操作和可选的桌面自动化。',
  onboardingAccessibilityDesc: '允许后台检查界面元素并执行点击，不抢占窗口焦点。',
  onboardingScreenRecordingDesc: '允许在桌面任务需要视觉上下文时截取屏幕画面。',
  onboardingWindowsNoExtraToggles: '无需额外的系统隐私开关',
  onboardingWindowsGuiHint: 'GUI 自动化助手稍后可在右侧面板的「桌面控制」标签页中开关。',
  onboardingSafetyTitle: '本地执行安全与控制',
  onboardingSafetyDesc: '选择 CubePlex 在修改本地文件或执行命令前的确认方式。',
  approvalAskTitle: '每次询问（推荐）',
  approvalAskDesc: '每次执行本地写入或终端命令前都弹出确认。',
  approvalTrustSessionTitle: '本会话信任（L1 自动批准）',
  approvalTrustSessionDesc: '自动批准已授权目录内的低风险编辑；高风险操作仍会询问。',
  approvalFullAutoTitle: '全自动',
  approvalFullAutoDesc: '在已授权文件夹内直接执行本地操作，不再弹出确认提示。',
  onboardingKillSwitchHint: '随时按下紧急停止快捷键，即可立即中止所有本地 Agent 活动。',
  skipForNow: '暂时跳过',
  stepBack: '上一步',
  stepNext: '下一步',
  getStarted: '开始使用',
  enterWorkbench: '进入工作台',
  statusReady: '已就绪',
  statusNotConfigured: '未配置',
  permissionGranted: '已授权',
  permissionNotGranted: '未授权',
  permissionUnknown: '未知',

  // ComposerExtras & ChatWorkbench composer controls
  composerModel: '模型',
  modelDefaultBadge: '默认',
  reasoningEffort: '思考强度',
  composerSkillsAndTools: '技能与工具',
  effortDefault: '默认',
  effortOff: '关闭',
  effortOn: '开启',
  effortAuto: '自动',
  effortMinimal: '极简',
  effortLow: '低',
  effortMedium: '中',
  effortHigh: '高',
  effortMax: '最高',
  closeMenu: '关闭菜单',
  uploadFailed: '失败',
  localBridgeTooltipReady: '通过 Local Bridge 在本机运行工具',
  localBridgeTooltipUnpaired: '请先登录并配对此设备',
  approvalModeLabel: '审批模式',
  approvalModeAsk: '每次询问',
  approvalModeTrustSession: '本会话信任',
  approvalModeFullAuto: '全自动',

  // Tool detail drawer
  toolInput: '输入',
  toolOutput: '输出',
  toolError: '错误',
  toolOutputTruncated: '…（已截断）',

  // P0-1: Steer queue, Retry & Model failover
  steerQueued: '引导消息已排队',
  steerSending: '正在发送引导…',
  steerCancel: '取消引导',
  retryAction: '重试',
  retryingStatus: '正在重试…',
  modelFailover: '模型故障切换',
  streamDisconnected: '连接已断开',

  // P0-2: Rich tool cards
  richCardSubagent: '子代理',
  richCardArtifactSaved: '产物已保存',
  richCardOpenInArtifacts: '在产物面板打开',
  richCardGeneratedImage: '生成的图片',
  richCardPresentedFile: '展示的文件',
  richCardWidgetPreview: '组件预览',
  richCardShowSource: '查看源码',
  richCardShowPreview: '查看预览',

  // P1-4 & P1-5: Group chat, Share modal & Context mentions
  shareConversation: '分享对话',
  createShareLink: '创建分享链接',
  copyLink: '复制链接',
  linkCopied: '链接已复制',
  revokeLink: '撤销链接',
  publicShareLink: '公开分享链接',
  shareLinkDesc: '任何持有此链接的人均可只读查看本对话内容。',
  groupMembers: '群组成员',
  memberCountLabel: '成员',
  contextAddTitle: '添加上下文',
  contextFolders: '文件夹',
  contextBrowserTabs: '浏览器标签页',
  contextNoMatches: '无匹配的上下文',

  // SettingsModal & P2-7/P2-8 Advanced Settings, Shortcuts, Security, Updates
  closeSettings: '关闭设置',
  deviceIdLabel: '设备 ID',
  versionLabel: '版本',
  settingsTabGeneral: '通用',
  settingsTabShortcuts: '快捷键',
  settingsTabSecurity: '安全与审批',
  settingsTabUpdates: '更新',
  shortcutsTitle: '键盘快捷键',
  shortcutEmergencyStop: '紧急停止（Local Bridge）',
  shortcutNewChat: '新对话',
  shortcutSearch: '搜索对话',
  shortcutSettings: '打开设置',
  securityAndApprovals: '安全与审批',
  approvalMatrixTitle: '审批风险等级',
  protectedPaths: '受保护路径',
  protectedPathsDesc: '敏感系统目录与凭据路径始终禁止本地 Agent 访问。',
  notificationsLabel: '桌面通知',
  desktopNotificationsDesc: '需要审批或后台任务完成时发送系统通知。',
  updatesTitle: '应用更新',
  checkForUpdates: '检查更新',
  checkingForUpdates: '正在检查更新…',
  updateAvailable: '发现新版本',
  downloadingUpdate: '正在下载更新…',
  updateDownloaded: '更新已就绪',
  restartToUpdate: '重启并更新',
  upToDate: '已是最新版本',
  updateDeferredWhileRunning: '任务运行中，已延迟更新',
  updatesUnsupported: '开发构建不支持自动更新。',
}

export const EXTENDED_MESSAGES: Record<DesktopLocale, Record<ExtendedMessageKey, string>> = {
  en: EXTENDED_EN,
  zh: EXTENDED_ZH,
}

export function te(locale: DesktopLocale, key: ExtendedMessageKey): string {
  return EXTENDED_MESSAGES[locale]?.[key] ?? EXTENDED_MESSAGES.en[key]
}
