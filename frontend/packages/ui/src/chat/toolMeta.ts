import {
  BookOpen,
  Bot,
  Code,
  Globe,
  Package,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

const TOOL_ICON_MAP: Record<string, LucideIcon> = {
  execute: Terminal,
  write: Code,
  edit: Code,
  read: Code,
  web_search: Search,
  search_web: Search,
  search: Search,
  web_fetch: Globe,
  fetch: Globe,
  read_url: Globe,
  code_execute: Code,
  python: Code,
  subagent: Bot,
  load_skill: BookOpen,
  save_artifact: Package,
}

function normalizeBareToolName(toolName: string): string {
  if (!toolName) return ''
  // MCP names can be prefixed with "server__tool" or "mcp__server__tool"
  const parts = toolName.split('__')
  return parts[parts.length - 1] ?? toolName
}

export function getToolIcon(toolName: string): LucideIcon {
  return TOOL_ICON_MAP[normalizeBareToolName(toolName)] ?? Wrench
}

/**
 * Extract the decoded prefix of a JSON string field from a possibly-incomplete
 * JSON object string (used while tool arguments are still streaming).
 */
export function extractJsonStringPrefix(raw: string, fieldName: string): string {
  const pattern = new RegExp(`"${fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*"`)
  const match = pattern.exec(raw)
  if (!match) return ''
  let i = match.index + match[0].length
  let out = ''
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '"') break
    if (ch === '\\') {
      if (i + 1 >= raw.length) break
      const next = raw[i + 1]
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '"' || next === '\\' || next === '/') out += next
      else if (next === 'u' && i + 5 < raw.length) {
        const hex = raw.slice(i + 2, i + 6)
        const code = Number.parseInt(hex, 16)
        if (!Number.isNaN(code)) out += String.fromCharCode(code)
        i += 4
      } else {
        out += next
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Extract a human-readable summary from tool arguments.
 * Prefer model-supplied `description` (short intent line) when present —
 * especially for `execute`, so users see intent instead of raw shell commands.
 */
export function getToolParamSummary(
  toolName: string,
  args: Record<string, unknown>,
  maxLen = 60,
): string {
  const desc = args.description
  if (typeof desc === 'string' && desc.trim()) {
    const d = desc.trim().replace(/\s+/g, ' ')
    return d.length > maxLen ? `${d.slice(0, maxLen)}...` : d
  }

  const bare = normalizeBareToolName(toolName)
  let value = ''
  if (bare === 'execute') {
    value = String(args.command ?? args.cmd ?? '')
  } else if (bare === 'write' || bare === 'edit' || bare === 'read') {
    value = String(args.file_path ?? args.file_name ?? args.path ?? '')
  } else if (bare === 'web_search' || bare === 'search_web' || bare === 'search') {
    value = String(args.query ?? args.q ?? '')
  } else if (bare === 'web_fetch' || bare === 'fetch') {
    value = String(args.url ?? '')
  } else if (bare === 'load_skill') {
    value = String(args.skill_name ?? '')
  } else {
    const firstVal = Object.entries(args).find(
      ([k, v]) => k !== 'description' && typeof v === 'string' && v.trim(),
    )
    value = firstVal ? String(firstVal[1]) : ''
  }
  if (value.length > maxLen) {
    return `${value.slice(0, maxLen)}...`
  }
  return value
}

/**
 * Summary for a still-streaming tool call whose arguments are incomplete JSON.
 * Prefer a completed-or-partial `description` so `execute` renders intent
 * instead of dumping a raw command mid-stream.
 */
export function getStreamingToolParamSummary(
  toolName: string,
  argsText: string,
  maxLen = 60,
): string {
  const desc = extractJsonStringPrefix(argsText, 'description')
  if (desc.trim()) {
    return getToolParamSummary(toolName, { description: desc }, maxLen)
  }
  if (normalizeBareToolName(toolName) === 'execute') return ''
  return argsText.trim()
}
