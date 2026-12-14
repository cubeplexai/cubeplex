import { useEffect } from 'react'
import { X } from 'lucide-react'
import type { DesktopSettings, ServerProfile } from '@shared/types'
import { t } from '../lib/i18n'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
  settings: DesktopSettings
  onUpdateSettings: (patch: Partial<DesktopSettings>) => Promise<void>
  profiles: ServerProfile[]
  activeProfileId: string
  onSwitchProfile: (profileId: string) => Promise<void>
  deviceId: string | null
  appVersion: string
  onOpenOnboarding: () => void
}

export function SettingsModal({
  open,
  onClose,
  settings,
  onUpdateSettings,
  profiles,
  activeProfileId,
  onSwitchProfile,
  deviceId,
  appVersion,
  onOpenOnboarding,
}: SettingsModalProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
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
      <div className="w-full max-w-md rounded-lg border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-foreground">{t(locale, 'desktopSettings')}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-4 p-4 text-xs">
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
                value={settings.locale}
                onChange={(e) =>
                  void onUpdateSettings({ locale: e.target.value as DesktopSettings['locale'] })
                }
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
              >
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

          <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
            <div>
              <div className="font-medium text-foreground">{t(locale, 'permissionsGuide')}</div>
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
            <div>Device ID: {deviceId ?? 'unpaired'}</div>
            <div>Version: {appVersion}</div>
          </div>
        </div>
      </div>
    </div>
  )
}
