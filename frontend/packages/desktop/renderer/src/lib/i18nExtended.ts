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

  // RightPanel — Browser relay
  extensionRelay: 'Extension Relay',
  relayWaiting: 'waiting',
  relayPort: 'Port',
  relayStarting: 'starting…',
  relayToken: 'Token',
  authorizedTabs: 'Authorized Tabs',
  noBrowserTabsAuthorized:
    'No browser tabs authorized. Pair the CubePlex Browser Relay extension and approve a tab to let agents inspect or interact with it.',
  disconnect: 'Disconnect',
  disconnectAllTabs: 'Disconnect All Tabs',

  // RightPanel — Files & Authorized Folders
  authorizedFolders: 'Authorized Folders',
  addFolder: 'Add Folder',
  removeItem: 'Remove',
  openInTerminal: 'Open in Terminal',
  noFoldersAuthorizedDesc:
    'No folders authorized yet. Add a folder to let agents read, edit, and run commands inside it.',

  // RightPanel — Background Tasks
  backgroundTasks: 'Background Tasks',

  // OnboardingModal
  onboardingTitle: 'Set up CubePlex Desktop',
  onboardingStepLabel: 'Step',
  onboardingOfLabel: 'of',
  onboardingAuthorizeFoldersTitle: 'Authorize local folders (optional)',
  onboardingAuthorizeFoldersDescMac:
    'When you run a turn on This Mac, agents can only read, edit, or execute commands inside folders you explicitly allow. You can add or remove folders anytime from the right panel.',
  onboardingAuthorizeFoldersDescWin:
    'When you run a turn on This PC, agents can only read, edit, or execute commands inside folders you explicitly allow. You can add or remove folders anytime from the right panel.',
  onboardingNoFoldersDesc:
    'No folders added yet. Click Add Folder to grant access to a project directory, or skip to use Cloud Sandbox first.',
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

  // Notifications & steer feedback
  steerNoActiveRun: 'No active run to steer',
  notifCommandApproval: 'Command approval required',
  notifAgentInput: 'Agent needs your input',
  notifRunCompleted: 'Response completed',

  // Share & SettingsModal
  shareConversation: 'Share conversation',
  closeSettings: 'Close settings',
  deviceIdLabel: 'Device ID',
  versionLabel: 'Version',
  launchAtLogin: 'Launch at login',
  launchAtLoginDesc: 'Start CubePlex Desktop automatically when you sign in.',
  shortcutQuickEntry: 'Quick Entry (Show / Hide)',
  shortcutQuickEntryDesc: 'Toggle or bring CubePlex Desktop to the front from anywhere.',
  shortcutRecord: 'Record',
  shortcutRecordingHint: 'Press keys…',
  shortcutCancel: 'Cancel',
  shortcutResetDefaults: 'Reset to Defaults',
  shortcutNeedModifier: 'Include at least one modifier key (Cmd/Ctrl, Alt, or Shift).',
} as const

export type ExtendedMessageKey = keyof typeof EXTENDED_EN

const EXTENDED_ZH: Record<ExtendedMessageKey, string> = {
  // RightPanel — header & environment switcher
  thisMac: '本机 Mac',
  thisPc: '本机电脑',
  cloudSandbox: '云端沙箱',
  cloudShort: '云端',
  closePanel: '关闭面板',
  toggleWorkspacePanel: '切换工作区面板',

  // RightPanel — Local Bridge & kill switch
  localBridge: '本地桥接',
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

  // RightPanel — Computer / GUI control
  desktopGuiControl: '桌面 GUI 控制',
  enabled: '已启用',
  disabled: '已禁用',
  desktopGuiDesc: '默认使用后台无障碍自动化操作，不抢占鼠标光标和窗口焦点。',
  guiHelperReady: '就绪',
  guiHelperNotFound: '未找到',
  refreshStatus: '刷新',
  macosPermissions: 'macOS 系统权限',
  systemPermissions: '系统权限',
  permissionAccessibility: '辅助功能',
  permissionScreenRecording: '屏幕录制',
  openSettings: '打开设置',

  // RightPanel — Browser relay
  extensionRelay: '浏览器扩展中继',
  relayWaiting: '等待中',
  relayPort: '端口',
  relayStarting: '启动中…',
  relayToken: '令牌',
  authorizedTabs: '已授权标签页',
  noBrowserTabsAuthorized:
    '暂无已授权的浏览器标签页。请先配对 CubePlex 浏览器中继扩展并授权标签页，以允许智能体查看或操作。',
  disconnect: '断开',
  disconnectAllTabs: '断开全部标签页',

  // RightPanel — Files & Authorized Folders
  authorizedFolders: '已授权文件夹',
  addFolder: '添加文件夹',
  removeItem: '移除',
  openInTerminal: '在终端中打开',
  noFoldersAuthorizedDesc: '尚未授权任何文件夹。添加文件夹后，智能体可在其中读取、编辑和执行命令。',

  // RightPanel — Background Tasks
  backgroundTasks: '后台任务',

  // OnboardingModal
  onboardingTitle: '配置 CubePlex 桌面端',
  onboardingStepLabel: '第',
  onboardingOfLabel: '步 / 共',
  onboardingAuthorizeFoldersTitle: '授权本地文件夹（可选）',
  onboardingAuthorizeFoldersDescMac:
    '在本机 Mac 上运行时，智能体只能在你明确授权的文件夹内读取、编辑或执行命令。你随时可以在右侧面板增删文件夹。',
  onboardingAuthorizeFoldersDescWin:
    '在本机电脑上运行时，智能体只能在你明确授权的文件夹内读取、编辑或执行命令。你随时可以在右侧面板增删文件夹。',
  onboardingNoFoldersDesc: '尚未添加文件夹。点击“添加文件夹”授权项目目录，或先跳过以使用云端沙箱。',
  onboardingMacosPermissionsTitle: 'macOS 系统权限',
  onboardingMacosPermissionsDesc:
    '如需让智能体查看或操作桌面应用，请授予“辅助功能”和“屏幕录制”权限。返回应用后状态会自动刷新。',
  onboardingWindowsPermissionsDesc:
    'CubePlex 桌面端使用当前 Windows 用户会话进行本地执行与可选桌面自动化。',
  onboardingAccessibilityDesc: '允许后台检查界面元素并执行点击，不抢占当前焦点。',
  onboardingScreenRecordingDesc: '允许在桌面任务需要视觉上下文时截取屏幕画面。',
  onboardingWindowsNoExtraToggles: '无需额外的系统隐私开关',
  onboardingWindowsGuiHint: '稍后可在右侧面板的“桌面控制”标签页中切换 GUI 自动化助手。',
  onboardingSafetyTitle: '本地执行安全与控制',
  onboardingSafetyDesc: '选择 CubePlex 在修改本地文件或运行命令前如何向你请求确认。',
  approvalAskTitle: '每次询问（推荐）',
  approvalAskDesc: '每次本地写入或执行命令前弹窗确认。',
  approvalTrustSessionTitle: '本会话信任（自动批准 L1）',
  approvalTrustSessionDesc: '自动批准授权文件夹内的低风险编辑，高风险操作仍会询问。',
  approvalFullAutoTitle: '全自动',
  approvalFullAutoDesc: '在授权文件夹内直接执行本地操作，不再弹窗确认。',
  onboardingKillSwitchHint: '随时按下紧急停止快捷键，即可立即中止所有本地智能体活动。',
  skipForNow: '暂时跳过',
  stepBack: '上一步',
  stepNext: '下一步',
  getStarted: '开始使用',
  permissionGranted: '已授予',
  permissionNotGranted: '未授予',
  permissionUnknown: '未知',

  // ComposerExtras & ChatWorkbench composer controls
  composerModel: '模型',
  modelDefaultBadge: '默认',
  reasoningEffort: '推理强度',
  composerSkillsAndTools: '技能与工具',
  effortDefault: '默认',
  effortOff: '关闭',
  effortOn: '开启',
  effortAuto: '自动',
  effortMinimal: '极低',
  effortLow: '低',
  effortMedium: '中',
  effortHigh: '高',
  effortMax: '最高',
  closeMenu: '关闭菜单',
  uploadFailed: '失败',
  localBridgeTooltipReady: '通过本地桥接在本机执行工具',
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

  // Notifications & steer feedback
  steerNoActiveRun: '当前没有运行中的任务',
  notifCommandApproval: '需要批准执行命令',
  notifAgentInput: '智能体需要你的回复',
  notifRunCompleted: '回复已完成',

  // Share & SettingsModal
  shareConversation: '分享对话',
  closeSettings: '关闭设置',
  deviceIdLabel: '设备 ID',
  versionLabel: '版本',
  launchAtLogin: '登录时自动启动',
  launchAtLoginDesc: '登录系统时自动启动 CubePlex 桌面端。',
  shortcutQuickEntry: '快速唤起（显示 / 隐藏）',
  shortcutQuickEntryDesc: '在任意位置快速唤起或隐藏 CubePlex 桌面端窗口。',
  shortcutRecord: '录制',
  shortcutRecordingHint: '请按下组合键…',
  shortcutCancel: '取消',
  shortcutResetDefaults: '恢复默认',
  shortcutNeedModifier: '请至少包含一个修饰键（Cmd/Ctrl、Alt 或 Shift）。',
}

export const EXTENDED_MESSAGES: Record<DesktopLocale, Record<ExtendedMessageKey, string>> = {
  en: EXTENDED_EN,
  zh: EXTENDED_ZH,
}

export function te(locale: DesktopLocale | undefined, key: ExtendedMessageKey): string {
  const table = locale === 'zh' ? EXTENDED_ZH : EXTENDED_EN
  return table[key] ?? EXTENDED_EN[key]
}
