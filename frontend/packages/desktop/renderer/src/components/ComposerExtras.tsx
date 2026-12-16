import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Plug,
  Plus,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react'
import type { AttachmentDto, ThinkingLevel } from '@cubeplex/core'
import { ModelBrandLogo, inferModelBrand, modelIdFromPrimary } from '@cubeplex/ui'
import type { DesktopLocale } from '@shared/types'
import {
  formatFileSize,
  presetDisplayLabel,
  reasoningLevels,
  type SlashCommandItem,
  type WorkspacePresetSummary,
} from '../lib/composerHelpers'
import { te } from '../lib/i18nExtended'

export interface PendingAttachmentItem {
  localId: string
  filename: string
  sizeBytes: number
  isImage: boolean
  previewUrl: string | null
  progress: number
  status: 'uploading' | 'ready' | 'error'
  error?: string
  dto?: AttachmentDto
}

const THINKING_LABEL_KEYS: Record<
  ThinkingLevel,
  | 'effortDefault'
  | 'effortOff'
  | 'effortOn'
  | 'effortAuto'
  | 'effortMinimal'
  | 'effortLow'
  | 'effortMedium'
  | 'effortHigh'
  | 'effortMax'
> = {
  default: 'effortDefault',
  off: 'effortOff',
  on: 'effortOn',
  auto: 'effortAuto',
  minimal: 'effortMinimal',
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  max: 'effortMax',
}

function thinkingLabel(locale: DesktopLocale, level: ThinkingLevel): string {
  return te(locale, THINKING_LABEL_KEYS[level] ?? 'effortDefault')
}

interface ModelEffortPickerProps {
  presets: WorkspacePresetSummary[]
  selectedModelKey: string | null
  onSelectModelKey: (key: string | null) => void
  thinkingLevel: ThinkingLevel
  onChangeThinkingLevel: (level: ThinkingLevel) => void
  locale?: DesktopLocale
}

function brandForPreset(preset: WorkspacePresetSummary | null): string | null {
  if (!preset) return null
  const modelId = preset.model_id ?? modelIdFromPrimary(preset.primary)
  return inferModelBrand(modelId, preset.model_display_name)
}

export function ModelEffortPicker({
  presets,
  selectedModelKey,
  onSelectModelKey,
  thinkingLevel,
  onChangeThinkingLevel,
  locale = 'en',
}: ModelEffortPickerProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  const activePreset = useMemo(() => {
    if (selectedModelKey) {
      return presets.find((p) => p.key === selectedModelKey) ?? null
    }
    return presets.find((p) => p.is_default) ?? presets[0] ?? null
  }, [presets, selectedModelKey])

  const levels = useMemo(() => reasoningLevels(activePreset), [activePreset])
  const showEffort = levels.length > 1

  if (presets.length === 0) return null

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex h-7 max-w-[200px] items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <ModelBrandLogo
          brand={brandForPreset(activePreset)}
          label={presetDisplayLabel(activePreset)}
          size="xs"
        />
        <span className="truncate font-medium text-foreground/90">
          {presetDisplayLabel(activePreset)}
        </span>
        {showEffort && thinkingLevel !== 'default' && (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
            {thinkingLabel(locale, thinkingLevel)}
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 opacity-70" />
      </button>

      {open && (
        <div className="absolute bottom-9 right-0 z-40 w-72 rounded-lg border border-border bg-popover p-2 text-xs shadow-lg">
          <div className="mb-1 px-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            {te(locale, 'composerModel')}
          </div>
          <div className="max-h-52 space-y-0.5 overflow-y-auto">
            {presets.map((p) => {
              const selected =
                selectedModelKey === p.key || (selectedModelKey === null && p.is_default)
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => {
                    onSelectModelKey(p.is_default ? null : p.key)
                    const nextLevels = reasoningLevels(p)
                    if (!nextLevels.includes(thinkingLevel)) {
                      onChangeThinkingLevel('default')
                    }
                  }}
                  className={`flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                    selected ? 'bg-muted text-foreground' : 'text-foreground/90 hover:bg-muted/60'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <ModelBrandLogo
                      brand={brandForPreset(p)}
                      label={presetDisplayLabel(p)}
                      size="sm"
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium capitalize">{p.key}</span>
                        {p.is_default && (
                          <span className="rounded bg-primary/10 px-1 text-[10px] text-primary">
                            {te(locale, 'modelDefaultBadge')}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {presetDisplayLabel(p)}
                      </div>
                    </div>
                  </div>
                  {selected && <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />}
                </button>
              )
            })}
          </div>

          {showEffort && (
            <div className="mt-2 border-t border-border pt-2">
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  {te(locale, 'reasoningEffort')}
                </span>
                <span className="font-mono text-[11px] font-medium text-foreground">
                  {thinkingLabel(locale, thinkingLevel)}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={levels.length - 1}
                step={1}
                value={Math.max(0, levels.indexOf(thinkingLevel))}
                onChange={(e) => {
                  const next = levels[Number(e.target.value)]
                  if (next) onChangeThinkingLevel(next)
                }}
                aria-label="Reasoning effort"
                className="w-full accent-primary"
              />
              <div className="mt-0.5 flex justify-between text-[10px] text-muted-foreground">
                <span>{thinkingLabel(locale, levels[0])}</span>
                <span>{thinkingLabel(locale, levels[levels.length - 1])}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface SlashCommandMenuProps {
  items: SlashCommandItem[]
  selectedIndex: number
  onSelect: (item: SlashCommandItem) => void
  onClose: () => void
  locale?: DesktopLocale
}

export function SlashCommandMenu({
  items,
  selectedIndex,
  onSelect,
  onClose,
  locale = 'en',
}: SlashCommandMenuProps) {
  if (items.length === 0) return null

  return (
    <div className="absolute bottom-full left-0 right-0 z-40 mb-1.5 max-h-60 overflow-y-auto rounded-lg border border-border bg-card p-1.5 text-xs shadow-lg">
      <div className="flex items-center justify-between px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        <span>{te(locale, 'composerSkillsAndTools')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={te(locale, 'closeMenu')}
          className="rounded p-0.5 hover:bg-muted"
        >
          <X className="size-3" />
        </button>
      </div>
      {items.map((item, idx) => (
        <button
          key={item.id}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault()
            onSelect(item)
          }}
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
            idx === selectedIndex ? 'bg-muted text-foreground' : 'hover:bg-muted/60'
          }`}
        >
          {item.kind === 'skill' ? (
            <Sparkles className="size-3.5 shrink-0 text-primary" />
          ) : item.kind === 'mcp' ? (
            <Plug className="size-3.5 shrink-0 text-emerald-500" />
          ) : (
            <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-foreground">{item.name}</div>
            <div className="truncate text-[11px] text-muted-foreground">{item.description}</div>
          </div>
          {item.badge && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {item.badge}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}

interface AttachmentChipsProps {
  items: PendingAttachmentItem[]
  onRemove: (localId: string) => void
  locale?: DesktopLocale
}

export function DesktopComposerAddMenu({
  canAttach,
  canSkills,
  attachLabel,
  skillsLabel,
  onAttach,
  onSkills,
}: {
  canAttach: boolean
  canSkills: boolean
  attachLabel: string
  skillsLabel: string
  onAttach: () => void
  onSkills: () => void
}) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!canAttach && !canSkills) return null

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${attachLabel} / ${skillsLabel}`}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <Plus className={`size-4 transition-transform duration-fast ${open ? 'rotate-45' : ''}`} />
      </button>

      {open && (
        <div className="absolute bottom-9 left-0 z-40 w-48 rounded-lg border border-border bg-popover p-1 text-xs shadow-lg">
          {canAttach && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onAttach()
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <Paperclip className="size-3.5 text-muted-foreground" />
              <span>{attachLabel}</span>
            </button>
          )}
          {canSkills && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onSkills()
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <Sparkles className="size-3.5 text-muted-foreground" />
              <span>{skillsLabel}</span>
              <span className="ml-auto font-mono text-[10px] text-faint">/</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function AttachmentChips({ items, onRemove, locale = 'en' }: AttachmentChipsProps) {
  if (items.length === 0) return null

  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5 px-1">
      {items.map((item) => (
        <div
          key={item.localId}
          className={`inline-flex max-w-[220px] items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
            item.status === 'error'
              ? 'border-destructive/50 bg-destructive/5 text-destructive'
              : 'border-border bg-muted/50 text-foreground'
          }`}
        >
          {item.isImage && item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.filename}
              className="size-5 shrink-0 rounded object-cover"
            />
          ) : item.isImage ? (
            <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11px] font-medium">{item.filename}</div>
            <div className="text-[10px] text-muted-foreground">
              {item.status === 'uploading'
                ? `${Math.round(item.progress * 100)}%`
                : item.status === 'error'
                  ? item.error || te(locale, 'uploadFailed')
                  : formatFileSize(item.sizeBytes)}
            </div>
          </div>
          {item.status === 'uploading' && (
            <Loader2 className="size-3 shrink-0 animate-spin text-primary" />
          )}
          <button
            type="button"
            onClick={() => onRemove(item.localId)}
            aria-label={`Remove ${item.filename}`}
            className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
    </div>
  )
}
