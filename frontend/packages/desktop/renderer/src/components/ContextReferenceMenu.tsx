import { useEffect, useRef } from 'react'
import { FileCode, FileText, Folder, Globe, Sparkles, X } from 'lucide-react'
import { formatSkillLabel } from '@cubeplex/core'
import type { DesktopLocale } from '@shared/types'
import type { ContextReference, SelectedSkillChip } from '../lib/contextMentions'

const CODE_FILE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|sql|css|scss|html|xml|json|yaml|yml|toml|vue|svelte)$/i

function isCodeFileName(name: string): boolean {
  return CODE_FILE_EXT_RE.test(name)
}

function renderContextIcon(ref: ContextReference, sizeClass: string) {
  if (ref.kind === 'folder') {
    return <Folder className={`${sizeClass} shrink-0 text-amber-500`} aria-hidden />
  }
  if (ref.kind === 'file') {
    return isCodeFileName(ref.label) ? (
      <FileCode className={`${sizeClass} shrink-0 text-primary`} aria-hidden />
    ) : (
      <FileText className={`${sizeClass} shrink-0 text-muted-foreground`} aria-hidden />
    )
  }
  return <Globe className={`${sizeClass} shrink-0 text-sky-500`} aria-hidden />
}

const COPY = {
  en: {
    menuTitle: 'Mention local folder, file, or browser tab',
    empty: 'No matching authorized folders, files, or browser tabs.',
    folderBadge: 'Folder',
    fileBadge: 'File',
    tabBadge: 'Tab',
    closeMenu: 'Close context menu',
    chipsAria: 'Selected skills and context references',
    removeSkill: (name: string) => `Remove skill ${name}`,
    removeContext: (label: string) => `Remove context ${label}`,
  },
  zh: {
    menuTitle: '引用本地目录、文件或浏览器标签页',
    empty: '没有匹配的已授权目录、文件或浏览器标签页。',
    folderBadge: '目录',
    fileBadge: '文件',
    tabBadge: '标签页',
    closeMenu: '关闭引用菜单',
    chipsAria: '已选技能与上下文引用',
    removeSkill: (name: string) => `移除技能 ${name}`,
    removeContext: (label: string) => `移除引用 ${label}`,
  },
} as const

export interface ContextReferenceMenuProps {
  items: ContextReference[]
  selectedIndex: number
  onSelect: (item: ContextReference) => void
  onClose?: () => void
  locale?: DesktopLocale
}

export function ContextReferenceMenu({
  items,
  selectedIndex,
  onSelect,
  onClose,
  locale = 'en',
}: ContextReferenceMenuProps) {
  const copy = COPY[locale] ?? COPY.en
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!onClose) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  useEffect(() => {
    const container = listRef.current
    if (!container) return
    const activeEl = container.querySelector<HTMLButtonElement>(
      `[data-context-item-index="${selectedIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  return (
    <div
      role="listbox"
      aria-label={copy.menuTitle}
      className="absolute bottom-full left-0 right-0 z-40 mb-1.5 overflow-hidden rounded-lg border border-border bg-popover text-xs shadow-lg"
    >
      <div className="flex items-center justify-between border-b border-border/60 px-2.5 py-1.5">
        <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          {copy.menuTitle}
        </span>
        {onClose && (
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault()
              onClose()
            }}
            aria-label={copy.closeMenu}
            className="grid size-4 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        )}
      </div>

      <div ref={listRef} className="max-h-56 overflow-y-auto p-1">
        {items.length === 0 ? (
          <div className="px-2.5 py-3 text-center text-[11px] text-muted-foreground">
            {copy.empty}
          </div>
        ) : (
          items.map((item, idx) => {
            const isSelected = idx === selectedIndex
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-context-item-index={idx}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onSelect(item)
                }}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  isSelected ? 'bg-muted text-foreground' : 'hover:bg-muted/60'
                }`}
              >
                {renderContextIcon(item, 'size-3.5')}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">{item.label}</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {item.detail}
                  </div>
                </div>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {item.kind === 'folder'
                    ? copy.folderBadge
                    : item.kind === 'file'
                      ? copy.fileBadge
                      : copy.tabBadge}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

export interface ComposerContextAndSkillChipsProps {
  contextRefs: ContextReference[]
  skills: SelectedSkillChip[]
  onRemoveContextRef: (id: string) => void
  onRemoveSkill: (id: string) => void
  locale?: DesktopLocale
  className?: string
}

export function ComposerContextAndSkillChips({
  contextRefs,
  skills,
  onRemoveContextRef,
  onRemoveSkill,
  locale = 'en',
  className = '',
}: ComposerContextAndSkillChipsProps) {
  if (contextRefs.length === 0 && skills.length === 0) return null
  const copy = COPY[locale] ?? COPY.en

  return (
    <div
      className={`mb-1.5 flex flex-wrap gap-1.5 px-1 ${className}`.trim()}
      data-testid="composer-context-skill-chips"
      aria-label={copy.chipsAria}
    >
      {skills.map((skill) => {
        const label = formatSkillLabel(skill.name)
        return (
          <span
            key={skill.id}
            data-testid={`composer-skill-chip-${skill.name}`}
            title={label.canonical}
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border bg-muted/60 py-0.5 pl-1.5 pr-0.5 text-xs text-foreground"
          >
            <Sparkles className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            <span className="max-w-36 truncate font-medium">{label.primary}</span>
            <button
              type="button"
              onClick={() => onRemoveSkill(skill.id)}
              aria-label={copy.removeSkill(label.primary)}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent"
            >
              <X className="size-3" />
            </button>
          </span>
        )
      })}

      {contextRefs.map((ref) => (
        <span
          key={ref.id}
          data-testid={`composer-context-chip-${ref.id}`}
          title={ref.detail}
          className="inline-flex h-6 max-w-[240px] items-center gap-1 rounded-md border border-border bg-muted/60 py-0.5 pl-1.5 pr-0.5 text-xs text-foreground"
        >
          {renderContextIcon(ref, 'size-3')}
          <span className="truncate font-medium">@{ref.label}</span>
          <button
            type="button"
            onClick={() => onRemoveContextRef(ref.id)}
            aria-label={copy.removeContext(ref.label)}
            className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
    </div>
  )
}
