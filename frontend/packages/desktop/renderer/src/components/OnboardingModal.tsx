import { useEffect, useState } from 'react'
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
  DesktopPlatform,
  GuiPermissionStatus,
} from '@shared/types'
import { CubePlexMark } from './CubePlexMark'

interface OnboardingModalProps {
  open: boolean
  platform: DesktopPlatform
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

function PermissionBadge({ status }: { status: GuiPermissionStatus }) {
  if (status === 'granted') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="size-3" />
        Granted
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
      <ShieldAlert className="size-3" />
      {status === 'denied' ? 'Not granted' : 'Unknown'}
    </span>
  )
}

export function OnboardingModal({
  open,
  platform,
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

  useEffect(() => {
    if (open) setStep(0)
  }, [open])

  useEffect(() => {
    if (!open || step !== 1) return
    onRefreshGuiStatus()
    const handleFocus = () => onRefreshGuiStatus()
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [open, step, onRefreshGuiStatus])

  if (!open) return null

  const shortcut = platform === 'windows' ? 'Ctrl+Shift+.' : '⌘⇧.'
  const deviceLabel = platform === 'windows' ? 'This PC' : 'This Mac'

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
                Set up CubePlex Desktop
              </h2>
              <p className="text-[11px] text-muted-foreground">
                Step {step + 1} of {TOTAL_STEPS}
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
                  Authorize local folders (optional)
                </h3>
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  When you run a turn on{' '}
                  <span className="font-medium text-foreground">{deviceLabel}</span>, agents can
                  only read, edit, or execute commands inside folders you explicitly allow. You can
                  add or remove folders anytime from the right panel.
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Authorized Folders ({bridgeState.roots.length})
                  </span>
                  <button
                    type="button"
                    onClick={onAddRoot}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <FolderPlus className="size-3.5 text-primary" />
                    <span>Add Folder</span>
                  </button>
                </div>

                {bridgeState.roots.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-5 text-center text-muted-foreground">
                    No folders added yet. Click{' '}
                    <span className="font-medium text-foreground">Add Folder</span> to grant access
                    to a project directory, or skip to use Cloud Sandbox first.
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
                    {platform === 'macos' ? 'macOS System Permissions' : 'System Permissions'}
                  </h3>
                  <p className="mt-1 leading-relaxed text-muted-foreground">
                    {platform === 'macos'
                      ? 'Grant Accessibility and Screen Recording permissions if you want agents to inspect or control desktop apps. Status refreshes automatically when you return.'
                      : 'CubePlex Desktop uses your standard Windows user session for local execution and optional desktop automation.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onRefreshGuiStatus}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                >
                  <RefreshCw className="size-3" />
                  <span>Refresh</span>
                </button>
              </div>

              {platform === 'macos' ? (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background p-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="size-4 text-primary" />
                        <span className="font-medium text-foreground">Accessibility</span>
                        <PermissionBadge status={bridgeState.gui.permissions.accessibility} />
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        Allows background UI inspection and clicks without stealing focus.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPrivacySettings('accessibility')}
                      className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      Open Settings
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background p-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="size-4 text-primary" />
                        <span className="font-medium text-foreground">Screen Recording</span>
                        <PermissionBadge status={bridgeState.gui.permissions.screenRecording} />
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        Allows taking screenshots when visual context is needed for desktop tasks.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPrivacySettings('screen')}
                      className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      Open Settings
                    </button>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-border bg-background p-3.5 text-muted-foreground">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <CheckCircle2 className="size-4 text-emerald-500" />
                    <span>No extra OS privacy toggles required</span>
                  </div>
                  <p className="mt-1 text-[11px]">
                    GUI automation helper ({' '}
                    <span className="font-mono">
                      agent-desktop: {bridgeState.gui.available ? 'ready' : 'not found'}
                    </span>{' '}
                    ) can be toggled later in the right panel&apos;s Computer tab.
                  </p>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Local execution safety &amp; controls
                </h3>
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  Choose how CubePlex asks for confirmation before modifying local files or running
                  commands on {deviceLabel}.
                </p>
              </div>

              <div className="space-y-2">
                {(
                  [
                    {
                      id: 'ask',
                      title: 'Ask every time (Recommended)',
                      desc: 'Prompt before each local write or shell command.',
                    },
                    {
                      id: 'trust_session',
                      title: 'Trust session (L1 auto-approved)',
                      desc: 'Auto-approve low-risk edits in authorized folders; still ask for higher risk.',
                    },
                    {
                      id: 'full_auto',
                      title: 'Full Auto',
                      desc: 'Run local actions inside authorized folders without confirmation prompts.',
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
                  Press{' '}
                  <kbd className="rounded border border-border bg-background px-1 py-0.5 font-mono text-[10px]">
                    {shortcut}
                  </kbd>{' '}
                  at any time to immediately halt all local agent activity.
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
            Skip for now
          </button>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
              >
                <ArrowLeft className="size-3.5" />
                <span>Back</span>
              </button>
            )}
            {step < TOTAL_STEPS - 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => Math.min(TOTAL_STEPS - 1, s + 1))}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <span>Next</span>
                <ArrowRight className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onComplete}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <span>Get Started</span>
                <ArrowRight className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
