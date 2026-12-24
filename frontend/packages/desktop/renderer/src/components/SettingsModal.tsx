import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import {
  DEFAULT_DESKTOP_SHORTCUTS,
  type DesktopApprovalMode,
  type DesktopPlatform,
  type DesktopSettings,
  type DesktopShortcuts,
  type DesktopUpdateState,
  type ServerProfile,
  type ShortcutRegistrationResult,
} from '@shared/types'
import { t } from '../lib/i18n'
import { te } from '../lib/i18nExtended'
import {
  SettingsNavRail,
  SettingsSecurityPane,
  SettingsShortcutsPane,
  SettingsUpdatesPane,
  type SettingsTabId,
} from './SettingsAdvancedTabs'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
  settings: DesktopSettings
  onUpdateSettings: (patch: Partial<DesktopSettings>) => Promise<void>
  onShortcutsSynced?: (shortcuts: DesktopShortcuts) => void
  profiles: ServerProfile[]
  activeProfileId: string
  onSwitchProfile: (profileId: string) => Promise<void>
  deviceId: string | null
  appVersion: string
  platform?: DesktopPlatform
  approvalMode?: DesktopApprovalMode
  onChangeApprovalMode?: (mode: DesktopApprovalMode) => void
  killSwitchActive?: boolean
  updateState?: DesktopUpdateState
  hasActiveRuns?: boolean
  onCheckForUpdates?: () => void | Promise<void>
  onDownloadUpdate?: () => void | Promise<void>
  onQuitAndInstall?: () => void | Promise<void>
  onOpenOnboarding: () => void
}

export function SettingsModal({
  open,
  onClose,
  settings,
  onUpdateSettings,
  onShortcutsSynced,
  profiles,
  activeProfileId,
  onSwitchProfile,
  deviceId,
  appVersion,
  platform = 'macos',
  approvalMode,
  onChangeApprovalMode,
  killSwitchActive,
  updateState,
  hasActiveRuns = false,
  onCheckForUpdates,
  onDownloadUpdate,
  onQuitAndInstall,
  onOpenOnboarding,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>('general')

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null
  const locale = settings.locale

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-foreground">{t(locale, 'desktopSettings')}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={te(locale, 'closeSettings')}
            className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <SettingsNavRail
            activeTab={activeTab}
            onSelectTab={setActiveTab}
            locale={locale}
            hasUpdateAvailable={
              updateState?.status === 'available' || updateState?.status === 'downloaded'
            }
          />

          <div className="min-w-0 flex-1 overflow-y-auto bg-background p-4 text-xs">
            {activeTab === 'general' ? (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="font-medium text-foreground" htmlFor="desktop-server-select">
                    {t(locale, 'activeServer')}
                  </label>
                  <select
                    id="desktop-server-select"
                    value={activeProfileId}
                    onChange={(e) => void onSwitchProfile(e.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label} ({p.baseUrl})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="font-medium text-foreground" htmlFor="desktop-theme-select">
                      {t(locale, 'appearance')}
                    </label>
                    <select
                      id="desktop-theme-select"
                      value={settings.theme}
                      onChange={(e) =>
                        void onUpdateSettings({ theme: e.target.value as DesktopSettings['theme'] })
                      }
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                    >
                      <option value="system">{t(locale, 'system')}</option>
                      <option value="light">{t(locale, 'light')}</option>
                      <option value="dark">{t(locale, 'dark')}</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="font-medium text-foreground" htmlFor="desktop-locale-select">
                      {t(locale, 'language')}
                    </label>
                    <select
                      id="desktop-locale-select"
                      value={settings.localePreference ?? 'system'}
                      onChange={(e) =>
                        void onUpdateSettings({
                          localePreference: e.target.value as DesktopSettings['localePreference'],
                        })
                      }
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                    >
                      <option value="system">{t(locale, 'system')}</option>
                      <option value="en">English</option>
                      <option value="zh">简体中文</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                  <div>
                    <div className="font-medium text-foreground">{t(locale, 'keepInTray')}</div>
                    <div className="text-muted-foreground">{t(locale, 'keepInTrayDesc')}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.hideToTrayOnClose}
                    onChange={(e) => void onUpdateSettings({ hideToTrayOnClose: e.target.checked })}
                    className="accent-primary"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                  <div>
                    <div className="font-medium text-foreground">{te(locale, 'launchAtLogin')}</div>
                    <div className="text-muted-foreground">{te(locale, 'launchAtLoginDesc')}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.openAtLogin)}
                    onChange={(e) => void onUpdateSettings({ openAtLogin: e.target.checked })}
                    className="accent-primary"
                  />
                </label>

                <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                  <div>
                    <div className="font-medium text-foreground">
                      {t(locale, 'permissionsGuide')}
                    </div>
                    <div className="text-muted-foreground">{t(locale, 'permissionsGuideDesc')}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onClose()
                      onOpenOnboarding()
                    }}
                    className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    {t(locale, 'openGuide')}
                  </button>
                </div>

                <div className="space-y-1 rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-muted-foreground">
                  <div>
                    {te(locale, 'deviceIdLabel')}: {deviceId ?? te(locale, 'deviceUnpaired')}
                  </div>
                  <div>
                    {te(locale, 'versionLabel')}: {appVersion}
                  </div>
                </div>
              </div>
            ) : activeTab === 'shortcuts' ? (
              <SettingsShortcutsPane
                platform={platform}
                locale={locale}
                shortcuts={settings.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS}
                onUpdateShortcuts={async (
                  patch: Partial<DesktopShortcuts>,
                ): Promise<ShortcutRegistrationResult> => {
                  const desktopShortcutsApi = window.cubeplexDesktop?.shortcuts
                  if (desktopShortcutsApi) {
                    const result = await desktopShortcutsApi.update(patch)
                    if (onShortcutsSynced) {
                      onShortcutsSynced(result.shortcuts)
                    } else {
                      await onUpdateSettings({ shortcuts: result.shortcuts })
                    }
                    return result
                  }
                  const next: DesktopShortcuts = {
                    ...(settings.shortcuts ?? DEFAULT_DESKTOP_SHORTCUTS),
                    ...patch,
                  }
                  await onUpdateSettings({ shortcuts: next })
                  return { shortcuts: next, errors: {} }
                }}
                onResetShortcuts={async (): Promise<ShortcutRegistrationResult> => {
                  const desktopShortcutsApi = window.cubeplexDesktop?.shortcuts
                  if (desktopShortcutsApi) {
                    const result = await desktopShortcutsApi.reset()
                    if (onShortcutsSynced) {
                      onShortcutsSynced(result.shortcuts)
                    } else {
                      await onUpdateSettings({ shortcuts: result.shortcuts })
                    }
                    return result
                  }
                  const next = { ...DEFAULT_DESKTOP_SHORTCUTS }
                  await onUpdateSettings({ shortcuts: next })
                  return { shortcuts: next, errors: {} }
                }}
              />
            ) : activeTab === 'security' ? (
              <SettingsSecurityPane
                platform={platform}
                locale={locale}
                approvalMode={approvalMode}
                onChangeApprovalMode={onChangeApprovalMode}
                killSwitchActive={killSwitchActive}
              />
            ) : (
              <SettingsUpdatesPane
                currentVersion={appVersion}
                updateState={updateState}
                onCheckForUpdates={onCheckForUpdates}
                onDownloadUpdate={onDownloadUpdate}
                onQuitAndInstall={onQuitAndInstall}
                hasActiveRuns={hasActiveRuns}
                locale={locale}
                platform={platform}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
