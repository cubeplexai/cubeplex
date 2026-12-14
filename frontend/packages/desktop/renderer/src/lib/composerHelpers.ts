import {
  toApiError,
  type ApiClient,
  type MCPEffectiveConnector,
  type ReasoningControl,
  type SkillInstall,
  type ThinkingLevel,
} from '@cubeplex/core'

export interface WorkspacePresetSummary {
  key: string
  kind: 'tier' | 'custom'
  primary: string
  description: string
  is_default: boolean
  provider_slug?: string | null
  model_id?: string | null
  model_display_name?: string | null
  context_window?: number | null
  reasoning_modes?: string[]
  reasoning_efforts?: string[]
  reasoning?: boolean | null
}

export async function fetchWorkspacePresets(client: ApiClient): Promise<WorkspacePresetSummary[]> {
  const res = await client.get('/api/v1/model-presets')
  if (!res.ok) throw await toApiError(res)
  const data = (await res.json()) as { presets?: WorkspacePresetSummary[] }
  return data.presets ?? []
}

export function reasoningLevels(preset: WorkspacePresetSummary | null): ThinkingLevel[] {
  const levels: ThinkingLevel[] = ['default']
  const modes = preset?.reasoning_modes ?? []
  if (modes.includes('off')) levels.push('off')
  if (modes.includes('on')) {
    const efforts = preset?.reasoning_efforts ?? []
    if (!efforts.length) levels.push('on')
    for (const effort of ['minimal', 'low', 'medium', 'high', 'max'] as const) {
      if (efforts.includes(effort)) levels.push(effort)
    }
  }
  if (
    modes.includes('auto') &&
    (!preset?.reasoning_efforts?.length || preset.reasoning_efforts.includes('medium'))
  ) {
    levels.push('auto')
  }
  return levels
}

export function reasoningFromThinking(level: ThinkingLevel): ReasoningControl | null {
  if (level === 'default') return null
  if (level === 'off' || level === 'on' || level === 'auto') {
    return { mode: level, summary: 'none' }
  }
  return { mode: 'on', effort: level, summary: 'none' }
}

export interface SlashCommandItem {
  id: string
  kind: 'command' | 'skill' | 'mcp'
  name: string
  description: string
  insertText: string
  badge?: string
}

export function buildSlashCommandItems(
  skills: SkillInstall[],
  mcpConnectors: MCPEffectiveConnector[],
): SlashCommandItem[] {
  const items: SlashCommandItem[] = [
    {
      id: 'cmd-compact',
      kind: 'command',
      name: '/compact',
      description: 'Compact conversation history to free up context window',
      insertText: '/compact',
      badge: 'Command',
    },
  ]

  const seenSkills = new Set<string>()
  for (const s of skills) {
    if (!s.enabled || seenSkills.has(s.name)) continue
    seenSkills.add(s.name)
    items.push({
      id: `skill-${s.install_id}`,
      kind: 'skill',
      name: `/${s.name}`,
      description: s.description || 'Workspace skill',
      insertText: `/${s.name} `,
      badge: 'Skill',
    })
  }

  for (const conn of mcpConnectors) {
    if (!conn.usable && !conn.workspace_state?.enabled) continue
    const label = conn.template?.name || conn.template?.slug || conn.install.connector_id
    items.push({
      id: `mcp-${conn.install.connector_id}`,
      kind: 'mcp',
      name: label,
      description:
        conn.template?.description || `${conn.install.tool_count ?? 0} MCP tools available`,
      insertText: `Use the ${label} MCP tool to `,
      badge: 'MCP',
    })
  }

  return items
}

export function filterSlashCommands(items: SlashCommandItem[], query: string): SlashCommandItem[] {
  const q = query.trim().replace(/^\/+/, '').toLowerCase()
  if (!q) return items
  return items.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      (item.badge?.toLowerCase().includes(q) ?? false),
  )
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function presetDisplayLabel(preset: WorkspacePresetSummary | null): string {
  if (!preset) return 'Default model'
  return preset.model_display_name || preset.model_id || preset.key
}
