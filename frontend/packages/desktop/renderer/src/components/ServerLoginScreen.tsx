import { useState } from 'react'
import { Globe, Plus, Trash2, ArrowRight, CheckCircle2, AlertCircle } from 'lucide-react'
import type { ServerProfile } from '@shared/types'
import { CubePlexMark } from './CubePlexMark'

interface ServerLoginScreenProps {
  profiles: ServerProfile[]
  activeProfileId: string
  authError: string | null
  onSelectProfile: (profileId: string) => Promise<void>
  onAddProfile: (url: string, label?: string) => Promise<void>
  onRemoveProfile: (profileId: string) => Promise<void>
  onStartLogin: (profileId: string) => Promise<void>
}

export function ServerLoginScreen({
  profiles,
  activeProfileId,
  authError,
  onSelectProfile,
  onAddProfile,
  onRemoveProfile,
  onStartLogin,
}: ServerLoginScreenProps) {
  const [showAdd, setShowAdd] = useState(false)
  const [serverUrl, setServerUrl] = useState('')
  const [serverLabel, setServerLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    setBusy(true)
    try {
      await onAddProfile(serverUrl, serverLabel || undefined)
      setServerUrl('')
      setServerLabel('')
      setShowAdd(false)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to validate server')
    } finally {
      setBusy(false)
    }
  }

  const handleLogin = async () => {
    setFormError(null)
    setBusy(true)
    try {
      await onStartLogin(activeProfileId)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to start sign-in')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <div className="drag-region h-10 shrink-0" />
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="w-full max-w-md space-y-6 rounded-lg border border-border bg-card p-6">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <CubePlexMark className="size-5 text-foreground" />
              CubePlex Desktop
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              Connect to your server
            </h1>
            <p className="text-sm text-muted-foreground">
              Sign in via your browser to pair this device with CubePlex Cloud or a self-hosted
              server.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">Server profile</span>
              <button
                type="button"
                onClick={() => setShowAdd((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <Plus className="size-3.5" />
                Add self-hosted
              </button>
            </div>

            <div className="space-y-1.5">
              {profiles.map((p) => {
                const active = p.id === activeProfileId
                return (
                  <div
                    key={p.id}
                    className={`flex items-center justify-between rounded-md border px-3 py-2.5 text-sm transition-colors ${
                      active
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-background hover:bg-muted/50'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        void onSelectProfile(p.id).catch((err: unknown) =>
                          setFormError(
                            err instanceof Error ? err.message : 'Failed to switch server',
                          ),
                        )
                      }
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <Globe className="size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{p.label}</div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {p.baseUrl}
                        </div>
                      </div>
                    </button>
                    <div className="ml-2 flex items-center gap-1.5">
                      {active && <CheckCircle2 className="size-4 text-primary" />}
                      {!p.isDefaultCloud && (
                        <button
                          type="button"
                          onClick={() =>
                            void onRemoveProfile(p.id).catch((err: unknown) =>
                              setFormError(
                                err instanceof Error ? err.message : 'Failed to remove server',
                              ),
                            )
                          }
                          aria-label={`Remove ${p.label}`}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {showAdd && (
            <form
              onSubmit={handleAdd}
              className="space-y-3 rounded-md border border-border bg-muted/40 p-3"
            >
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground" htmlFor="server-url">
                  Server URL
                </label>
                <input
                  id="server-url"
                  type="url"
                  required
                  placeholder="https://cubeplex.internal.company.com"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground" htmlFor="server-label">
                  Label (optional)
                </label>
                <input
                  id="server-label"
                  type="text"
                  placeholder="Company Self-Hosted"
                  value={serverLabel}
                  onChange={(e) => setServerLabel(e.target.value)}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAdd(false)}
                  className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {busy ? 'Probing…' : 'Save server'}
                </button>
              </div>
            </form>
          )}

          {(formError || authError) && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span>{formError || authError}</span>
            </div>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleLogin()}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            <span>Sign in with Browser</span>
            <ArrowRight className="size-4" />
          </button>
        </div>
      </div>
    </div>
  )
}
