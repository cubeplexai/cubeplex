import type { AuthorizedRoot, BrowserTabItem } from '@shared/types'

export type AuthorizedBrowserTab = BrowserTabItem

export interface AuthorizedFileCandidate {
  path: string
  relativePath: string
  rootLabel: string
  name: string
}

export interface ContextReference {
  id: string
  kind: 'folder' | 'file' | 'browser_tab'
  label: string
  detail: string
  value: string
}

export interface SelectedSkillChip {
  id: string
  name: string
  command: string
}

export interface AtMentionMatch {
  start: number
  end: number
  query: string
}

const TRIGGER_BOUNDARY_RE = /[\s([{「（"']/

function pathBasename(targetPath: string): string {
  const cleaned = targetPath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || targetPath
}

function urlFallbackLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname || rawUrl
  } catch {
    return rawUrl
  }
}

export function detectAtMentionQuery(draft: string, cursorPos: number): AtMentionMatch | null {
  if (!draft) return null
  const clampedCursor = Math.max(0, Math.min(cursorPos, draft.length))
  const beforeCursor = draft.slice(0, clampedCursor)
  const atIndex = beforeCursor.lastIndexOf('@')
  if (atIndex < 0) return null

  if (atIndex > 0 && !TRIGGER_BOUNDARY_RE.test(beforeCursor[atIndex - 1])) {
    return null
  }

  const query = beforeCursor.slice(atIndex + 1)
  if (/\s/.test(query)) {
    return null
  }

  return {
    start: atIndex,
    end: clampedCursor,
    query,
  }
}

export function filterContextCandidates(
  roots: AuthorizedRoot[],
  tabs: AuthorizedBrowserTab[],
  query: string,
  files: AuthorizedFileCandidate[] = [],
): ContextReference[] {
  const folderRefs: ContextReference[] = roots.map((root) => ({
    id: `folder:${root.id}`,
    kind: 'folder',
    label: root.label.trim() || pathBasename(root.path),
    detail: root.path,
    value: root.path,
  }))

  const fileRefs: ContextReference[] = files.map((file) => {
    const label = file.name.trim() || pathBasename(file.path)
    const rel = file.relativePath.trim()
    const detail =
      file.rootLabel.trim() && rel ? `${file.rootLabel.trim()}/${rel}` : rel || file.path
    return {
      id: `file:${file.path}`,
      kind: 'file',
      label,
      detail,
      value: file.path,
    }
  })

  const tabRefs: ContextReference[] = tabs.map((tab) => ({
    id: `tab:${tab.tabId}`,
    kind: 'browser_tab',
    label: tab.title.trim() || urlFallbackLabel(tab.url) || tab.tabId,
    detail: tab.url,
    value: tab.url,
  }))

  const all = [...folderRefs, ...fileRefs, ...tabRefs]
  const q = query.trim().toLowerCase()
  if (!q) return all

  return all.filter((ref) => {
    const kindKeywords =
      ref.kind === 'folder'
        ? 'folder directory local'
        : ref.kind === 'file'
          ? 'file local code document'
          : 'browser tab web page'
    return (
      ref.label.toLowerCase().includes(q) ||
      ref.detail.toLowerCase().includes(q) ||
      ref.value.toLowerCase().includes(q) ||
      kindKeywords.includes(q)
    )
  })
}

function normalizeSkillCommand(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return ''
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export function buildMessageWithContext(
  draft: string,
  refs: ContextReference[],
  skills: SelectedSkillChip[],
): string {
  const trimmedDraft = draft.trim()

  const seenCommands = new Set<string>()
  const skillCommands: string[] = []
  for (const skill of skills) {
    const cmd = normalizeSkillCommand(skill.command || skill.name)
    if (!cmd || seenCommands.has(cmd.toLowerCase())) continue
    seenCommands.add(cmd.toLowerCase())
    const alreadyPresent =
      trimmedDraft === cmd ||
      trimmedDraft.startsWith(`${cmd} `) ||
      trimmedDraft.startsWith(`${cmd}\n`)
    if (!alreadyPresent) {
      skillCommands.push(cmd)
    }
  }

  const seenRefIds = new Set<string>()
  const uniqueRefs: ContextReference[] = []
  for (const ref of refs) {
    if (!ref.id || seenRefIds.has(ref.id)) continue
    seenRefIds.add(ref.id)
    uniqueRefs.push(ref)
  }

  const bodyParts: string[] = []
  if (skillCommands.length > 0 && trimmedDraft) {
    bodyParts.push(`${skillCommands.join(' ')} ${trimmedDraft}`)
  } else if (skillCommands.length > 0) {
    bodyParts.push(skillCommands.join(' '))
  } else if (trimmedDraft) {
    bodyParts.push(trimmedDraft)
  }

  if (uniqueRefs.length > 0) {
    const refLines = uniqueRefs.map((ref) => {
      const prefix =
        ref.kind === 'folder' ? 'Local folder' : ref.kind === 'file' ? 'Local file' : 'Browser tab'
      if (ref.label && ref.label !== ref.value) {
        return `- ${prefix}: ${ref.label} (${ref.value})`
      }
      return `- ${prefix}: ${ref.value}`
    })
    bodyParts.push(`[Referenced context]\n${refLines.join('\n')}`)
  }

  return bodyParts.join('\n\n')
}
