import type { MCPEffectiveConnector } from '../types/mcp'
import type { AgentConfig, MemorySettings, WorkspaceSkills } from '../types/workspace-settings'
import { toApiError, type ApiClient } from './client'
import { wsListEffectiveConnectors } from './mcp'

export async function getAgentConfig(client: ApiClient): Promise<AgentConfig> {
  const res = await client.get('/api/v1/settings/agent')
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as AgentConfig
}

export async function updateAgentConfig(
  client: ApiClient,
  patch: Pick<AgentConfig, 'system_prompt'>,
): Promise<AgentConfig> {
  const res = await client.put('/api/v1/settings/agent', patch)
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as AgentConfig
}

export async function getMemorySettings(client: ApiClient): Promise<MemorySettings> {
  const res = await client.get('/api/v1/settings/memory')
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as MemorySettings
}

export async function updateMemorySettings(
  client: ApiClient,
  patch: MemorySettings,
): Promise<MemorySettings> {
  const res = await client.patch('/api/v1/settings/memory', patch)
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as MemorySettings
}

export async function listWorkspaceSkills(client: ApiClient): Promise<WorkspaceSkills> {
  const res = await client.get('/api/v1/settings/skills')
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as WorkspaceSkills
}

export async function toggleWorkspaceSkill(
  client: ApiClient,
  installId: string,
  enabled: boolean,
): Promise<{ install_id: string; enabled: boolean }> {
  const res = await client.patch(`/api/v1/settings/skills/${installId}`, { enabled })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as { install_id: string; enabled: boolean }
}

export async function installWorkspaceSkill(
  client: ApiClient,
  skillId: string,
  version: string,
): Promise<{ install_id: string; skill_id: string; scope: string }> {
  const res = await client.post('/api/v1/settings/skills', { skill_id: skillId, version })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as { install_id: string; skill_id: string; scope: string }
}

export async function deleteWorkspaceSkill(client: ApiClient, installId: string): Promise<void> {
  const res = await client.del(`/api/v1/settings/skills/${installId}`)
  if (!res.ok) throw await toApiError(res)
}

/**
 * Four-layer effective connector list for a workspace.
 */
export async function listWorkspaceMCPConnectors(
  client: ApiClient,
  wsId: string,
): Promise<MCPEffectiveConnector[]> {
  const data = await wsListEffectiveConnectors(client, wsId)
  return data.items
}
