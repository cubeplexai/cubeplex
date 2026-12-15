import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FolderOpen,
  FolderPlus,
  OctagonX,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import type {
  BridgeStateSnapshot,
  DesktopApprovalMode,
  DesktopLocale,
  DesktopPlatform,
  GuiPermissionStatus,
} from '@shared/types'
import { te } from '../lib/i18nExtended'
import { CubePlexMark } from './CubePlexMark'

interface OnboardingModalProps {
  open: boolean
  platform: DesktopPlatform
  locale?: DesktopLocale
  bridgeState: BridgeStateSnapshot
  approvalMode: DesktopApprovalMode
  onAddRoot: () => void
  onRemoveRoot: (rootId: string) => void
  onRefreshGuiStatus: () => void
  onOpenPrivacySettings: (pane: 'accessibility' | 'screen') => void
  onChangeApprovalMode: (mode: DesktopApprovalMode) => void
  onComplete: () => void
}

const TOTAL_STEPS = 3

function PermissionBadge({
  status,
  locale,
}: {
  status: GuiPermissionStatus
  locale: DesktopLocale
}) {
  if (status === 'granted') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="size-3" />
        {te(locale, 'permissionGranted')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
      <ShieldAlert className="size-3" />
      {status === 'denied' ? te(locale, 'permissionNotGranted') : te(locale, 'permissionUnknown')}
    </span>
  )
}

export function OnboardingModal({
  open,
  platform,
  locale = 'en',
  bridgeState,
  approvalMode,
  onAddRoot,
  onRemoveRoot,
  onRefreshGuiStatus,
  onOpenPrivacySettings,
  onChangeApprovalMode,
  onComplete,
}: OnboardingModalProps) {
  const [step, setStep] = useState(0)
  const onRefreshGuiStatusRef = useRef(onRefreshGuiStatus)
  useEffect(() => {
    onRefreshGuiStatusRef.current = onRefreshGuiStatus
  }, [onRefreshGuiStatus])

  useEffect(() => {
    if (open) setStep(0)
  }, [open])

  useEffect(() => {
    if (!open || step !== 1) return
    onRefreshGuiStatusRef.current()
    const handleFocus = () => onRefreshGuiStatusRef.current()
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [open, step])

  if (!open) return null

  const shortcut = platform === 'windows' ? 'Ctrl+Shift+.' : '⌘⇧.'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
    >
      <div className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2.5">
            <CubePlexMark className="size-5 text-foreground" />
            <div>
              <h2 id="onboarding-title" className="text-sm font-semibold text-foreground">
                {te(locale, 'onboardingTitle')}
              </h2>
              <p className="text-[11px] text-muted-foreground">
                {te(locale, 'onboardingStepLabel')} {step + 1} {te(locale, 'onboardingOfLabel')}{' '}
                {TOTAL_STEPS}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5" aria-hidden="true">
            {Array.from({ length: TOTAL_STEPS }).map((_, idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-all ${
                  idx === step
                    ? 'w-5 bg-primary'
                    : idx < step
                      ? 'w-2 bg-primary/50'
                      : 'w-2 bg-border'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="min-h-[260px] space-y-4 p-5 text-xs">
          {step === 0 && (
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  {te(locale, 'onboardingAuthorizeFoldersTitle')}
                </h3>
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  {platform === 'windows'
                    ? te(locale, 'onboardingAuthorizeFoldersDescWin')
                    : te(locale, 'onboardingAuthorizeFoldersDescMac')}
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    {te(locale, 'authorizedFolders')} ({bridgeState.roots.length})
                  </span>
                  <button
                    type="button"
                    onClick={onAddRoot}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <FolderPlus className="size-3.5 text-primary" />
                    <span>{te(locale, 'addFolder')}</span>
                  </button>
                </div>

                {bridgeState.roots.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-5 text-center text-muted-foreground">
                    {te(locale, 'onboardingNoFoldersDesc')}
                  </div>
                ) : (
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {bridgeState.roots.map((root) => (
                      <div
                        key={root.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FolderOpen className="size-3.5 shrink-0 text-primary" />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-foreground">{root.label}</div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {root.path}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onRemoveRoot(root.id)}
                          aria-label={`Remove ${root.label}`}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium text-foreground">
                    {platform === 'macos'
                      ? te(locale, 'onboardingMacosPermissionsTitle')
                      : te(locale, 'systemPermissions')}
                  </h3>
                  <p className="mt-1 leading-relaxed text-muted-foreground">
                    {platform === 'macos'
                      ? te(locale, 'onboardingMacosPermissionsDesc')
                      : te(locale, 'onboardingWindowsPermissionsDesc')}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onRefreshGuiStatus}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                >
                  <RefreshCw className="size-3" />
                  <span>{te(locale, 'refreshStatus')}</span>
                </button>
              </div>

              {platform === 'macos' ? (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background p-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="size-4 text-primary" />
                        <span className="font-medium text-foreground">
                          {te(locale, 'permissionAccessibility')}
                        </span>
                        <PermissionBadge
                          status={bridgeState.gui.permissions.accessibility}
                          locale={locale}
                        />
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {te(locale, 'onboardingAccessibilityDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPrivacySettings('accessibility')}
                      className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      {te(locale, 'openSettings')}
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background p-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="size-4 text-primary" />
                        <span className="font-medium text-foreground">
                          {te(locale, 'permissionScreenRecording')}
                        </span>
                        <PermissionBadge
                          status={bridgeState.gui.permissions.screenRecording}
                          locale={locale}
                        />
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {te(locale, 'onboardingScreenRecordingDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPrivacySettings('screen')}
                      className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      {te(locale, 'openSettings')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-border bg-background p-3.5 text-muted-foreground">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <CheckCircle2 className="size-4 text-emerald-500" />
                    <span>{te(locale, 'onboardingWindowsNoExtraToggles')}</span>
                  </div>
                  <p className="mt-1 text-[11px]">
                    {te(locale, 'onboardingWindowsGuiHint')} (
                    <span className="font-mono">
                      agent-desktop:{' '}
                      {bridgeState.gui.available
                        ? te(locale, 'guiHelperReady')
                        : te(locale, 'guiHelperNotFound')}
                    </span>
                    )
                  </p>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  {te(locale, 'onboardingSafetyTitle')}
                </h3>
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  {te(locale, 'onboardingSafetyDesc')}
                </p>
              </div>

              <div className="space-y-2">
                {(
                  [
                    {
                      id: 'ask',
                      title: te(locale, 'approvalAskTitle'),
                      desc: te(locale, 'approvalAskDesc'),
                    },
                    {
                      id: 'trust_session',
                      title: te(locale, 'approvalTrustSessionTitle'),
                      desc: te(locale, 'approvalTrustSessionDesc'),
                    },
                    {
                      id: 'full_auto',
                      title: te(locale, 'approvalFullAutoTitle'),
                      desc: te(locale, 'approvalFullAutoDesc'),
                    },
                  ] as const
                ).map((opt) => {
                  const selected = approvalMode === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onChangeApprovalMode(opt.id)}
                      className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-background hover:bg-muted/50'
                      }`}
                    >
                      <Shield
                        className={`mt-0.5 size-4 shrink-0 ${
                          selected ? 'text-primary' : 'text-muted-foreground'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-foreground">{opt.title}</div>
                        <div className="text-[11px] text-muted-foreground">{opt.desc}</div>
                      </div>
                    </button>
                  )
                })}
              </div>

              <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[11px] text-foreground">
                <OctagonX className="size-4 shrink-0 text-destructive" />
                <span>
                  <kbd className="mr-1.5 rounded border border-border bg-background px-1 py-0.5 font-mono text-[10px]">
                    {shortcut}
                  </kbd>
                  {te(locale, 'onboardingKillSwitchHint')}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-border bg-muted/20 px-5 py-3">
          <button
            type="button"
            onClick={onComplete}
            className="text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {te(locale, 'skipForNow')}
          </button>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
              >
                <ArrowLeft className="size-3.5" />
                <span>{te(locale, 'stepBack')}</span>
              </button>
            )}
            {step < TOTAL_STEPS - 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => Math.min(TOTAL_STEPS - 1, s + 1))}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <span>{te(locale, 'stepNext')}</span>
                <ArrowRight className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onComplete}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <span>{te(locale, 'getStarted')}</span>
                <ArrowRight className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
