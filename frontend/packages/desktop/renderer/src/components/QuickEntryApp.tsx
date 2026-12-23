import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUp, ExternalLink, Loader2, Monitor } from 'lucide-react'
import type { DesktopLocale, DesktopTheme } from '@shared/types'
import { CubePlexMark } from './CubePlexMark'

export interface QuickEntryBridgeApi {
  submit: (payload: {
    prompt: string
    attachScreenContext: boolean
  }) => Promise<{ ok: boolean; attachedScreen: boolean }>
  dismiss: () => Promise<void> | void
  resize?: (height: number) => Promise<number> | void
  openMainWindow?: () => Promise<void> | void
}

export interface QuickEntryAppProps {
  quickEntryApi?: QuickEntryBridgeApi
  initialLocale?: DesktopLocale
  initialTheme?: DesktopTheme
}

const COPY = {
  en: {
    placeholder: 'Ask CubePlex anything or describe a task…',
    includeScreen: 'Include Screen Context',
    openMain: 'Open Main Window',
    send: 'Send to CubePlex',
    hintEnter: 'Enter to send',
    hintShiftEnter: 'Shift+Enter newline',
    hintEsc: 'Esc to dismiss',
    submitError: 'Could not send prompt. Please try again.',
    dialogLabel: 'CubePlex Quick Entry',
  },
  zh: {
    placeholder: '向 CubePlex 提问或描述一个任务…',
    includeScreen: '附带屏幕上下文',
    openMain: '打开主窗口',
    send: '发送给 CubePlex',
    hintEnter: 'Enter 发送',
    hintShiftEnter: 'Shift+Enter 换行',
    hintEsc: 'Esc 关闭',
    submitError: '发送失败，请重试。',
    dialogLabel: 'CubePlex 快捷入口',
  },
} as const

export function isQuickEntryLocation(loc?: Pick<Location, 'search' | 'hash'> | null): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : null)
  if (!target) return false
  if (target.hash === '#quick-entry' || target.hash.startsWith('#quick-entry?')) {
    return true
  }
  try {
    const params = new URLSearchParams(target.search)
    return params.get('mode') === 'quick-entry'
  } catch {
    return false
  }
}

function getRuntimeQuickEntryApi(): QuickEntryBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = window.cubeplexDesktop as
    (typeof window.cubeplexDesktop & { quickEntry?: QuickEntryBridgeApi }) | undefined
  return bridge?.quickEntry
}

function applyThemeClass(theme: DesktopTheme): void {
  if (typeof document === 'undefined') return
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark)
  document.documentElement.classList.toggle('dark', isDark)
}

export function QuickEntryApp({
  quickEntryApi,
  initialLocale = 'en',
  initialTheme = 'system',
}: QuickEntryAppProps = {}) {
  const [prompt, setPrompt] = useState('')
  const [attachScreenContext, setAttachScreenContext] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [locale, setLocale] = useState<DesktopLocale>(initialLocale)
  const [theme, setTheme] = useState<DesktopTheme>(initialTheme)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const api = quickEntryApi ?? getRuntimeQuickEntryApi()
  const copy = COPY[locale] ?? COPY.en

  useEffect(() => {
    applyThemeClass(theme)
  }, [theme])

  const syncDesktopSettings = useCallback(() => {
    const desktopSettings = typeof window !== 'undefined' ? window.cubeplexDesktop?.settings : null
    if (!desktopSettings) return
    void desktopSettings
      .get()
      .then((settings) => {
        if (settings.locale === 'en' || settings.locale === 'zh') {
          setLocale(settings.locale)
        }
        if (
          settings.theme === 'light' ||
          settings.theme === 'dark' ||
          settings.theme === 'system'
        ) {
          setTheme(settings.theme)
        }
      })
      .catch(() => {
        // Keep defaults if settings IPC is unavailable.
      })
  }, [])

  useEffect(() => {
    syncDesktopSettings()
    const unsubShown = window.cubeplexDesktop?.quickEntry?.onShown?.(() => {
      syncDesktopSettings()
      setErrorText(null)
      textareaRef.current?.focus()
    })
    return () => {
      unsubShown?.()
    }
  }, [syncDesktopSettings])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.body.style.background = 'transparent'
    textareaRef.current?.focus()
    const onFocus = () => {
      textareaRef.current?.focus()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  const syncWindowHeight = useCallback(() => {
    const el = textareaRef.current
    if (el) {
      el.style.height = 'auto'
      const nextTextareaHeight = Math.min(168, Math.max(32, el.scrollHeight))
      el.style.height = `${nextTextareaHeight}px`
    }
    const container = containerRef.current
    if (container && api?.resize) {
      const measured = Math.ceil(container.getBoundingClientRect().height) + 16
      if (measured > 0) {
        void api.resize(Math.max(120, Math.min(320, measured)))
      }
    }
  }, [api])

  useEffect(() => {
    syncWindowHeight()
  }, [prompt, errorText, syncWindowHeight])

  const handleDismiss = useCallback(() => {
    setErrorText(null)
    void api?.dismiss()
  }, [api])

  const handleOpenMain = useCallback(() => {
    setErrorText(null)
    void api?.openMainWindow?.()
  }, [api])

  const handleSubmit = useCallback(async () => {
    const trimmed = prompt.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setErrorText(null)
    try {
      const result = await api?.submit({
        prompt: trimmed,
        attachScreenContext,
      })
      if (result && !result.ok) {
        setErrorText(copy.submitError)
        return
      }
      setPrompt('')
      setAttachScreenContext(false)
    } catch {
      setErrorText(copy.submitError)
    } finally {
      setSubmitting(false)
    }
  }, [api, attachScreenContext, copy.submitError, prompt, submitting])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        handleDismiss()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleDismiss])

  const canSubmit = prompt.trim().length > 0 && !submitting

  return (
    <div className="flex h-full w-full items-start justify-center bg-transparent p-2 text-foreground">
      <div
        ref={containerRef}
        role="dialog"
        aria-label={copy.dialogLabel}
        className="w-full overflow-hidden rounded-lg border border-border-strong bg-popover shadow-lg"
      >
        <div className="flex items-start gap-2.5 px-3.5 pb-2.5 pt-3">
          <div className="mt-1 flex size-5 shrink-0 items-center justify-center text-foreground">
            <CubePlexMark className="size-4" />
          </div>

          <textarea
            ref={textareaRef}
            rows={1}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value)
              if (errorText) setErrorText(null)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleSubmit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                handleDismiss()
              }
            }}
            placeholder={copy.placeholder}
            aria-label={copy.placeholder}
            disabled={submitting}
            className="no-drag max-h-42 min-h-8 flex-1 resize-none bg-transparent py-1 text-sm leading-relaxed text-foreground placeholder:text-faint focus:outline-none disabled:opacity-60"
          />

          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
            aria-label={copy.send}
            className="no-drag mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground transition-colors duration-fast hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <ArrowUp className="size-3.5" aria-hidden />
            )}
          </button>
        </div>

        {errorText && (
          <div
            role="alert"
            className="mx-3.5 mb-2 rounded border border-danger-border bg-danger-surface px-2.5 py-1.5 text-xs text-danger-fg"
          >
            {errorText}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-border bg-card px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-pressed={attachScreenContext}
              onClick={() => setAttachScreenContext((prev) => !prev)}
              className={`no-drag inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                attachScreenContext
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-raised text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Monitor className="size-3.5 shrink-0" aria-hidden />
              <span>{copy.includeScreen}</span>
            </button>

            <button
              type="button"
              onClick={handleOpenMain}
              className="no-drag inline-flex items-center gap-1.5 rounded-md border border-border bg-raised px-2 py-1 text-xs font-medium text-muted-foreground transition-colors duration-fast hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink className="size-3.5 shrink-0" aria-hidden />
              <span>{copy.openMain}</span>
            </button>
          </div>

          <div className="hidden items-center gap-2 font-mono text-2xs text-faint sm:flex">
            <span>{copy.hintEnter}</span>
            <span aria-hidden>·</span>
            <span>{copy.hintShiftEnter}</span>
            <span aria-hidden>·</span>
            <span>{copy.hintEsc}</span>
          </div>
        </div>
      </div>
    </div>
  )
}
