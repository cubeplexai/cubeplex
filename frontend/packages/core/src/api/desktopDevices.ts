import { toApiError, type ApiClient } from './client'

export type ExecutionTargetType = 'cloud_sandbox' | 'desktop_device'

export interface DesktopCapabilities {
  fs?: boolean
  shell?: boolean
  browser?: boolean
  gui?: boolean
  screen_recording?: boolean
  accessibility?: boolean
}

export interface DesktopDevice {
  id: string
  name: string
  platform: 'macos' | 'windows'
  arch: string
  app_version: string
  status: 'online' | 'offline' | 'revoked'
  capabilities: DesktopCapabilities
  authorized_roots: Array<{ id: string; label: string }>
  last_seen_at: string | null
}

export interface DesktopAuthorizeRequest {
  code_challenge: string
  code_challenge_method: 'S256'
  redirect_uri: string
  state: string
  org_id?: string | null
}

export interface DesktopAuthorizeResponse {
  redirect_url: string
}

export async function authorizeDesktopClient(
  client: ApiClient,
  body: DesktopAuthorizeRequest,
): Promise<DesktopAuthorizeResponse> {
  const res = await client.post('/api/v1/auth/desktop/authorize', body)
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as DesktopAuthorizeResponse
}

export async function listDesktopDevices(client: ApiClient): Promise<DesktopDevice[]> {
  const res = await client.get('/api/v1/me/desktop/devices')
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as DesktopDevice[]
}

export async function renameDesktopDevice(
  client: ApiClient,
  deviceId: string,
  name: string,
): Promise<DesktopDevice> {
  const res = await client.patch(`/api/v1/me/desktop/devices/${encodeURIComponent(deviceId)}`, {
    name,
  })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as DesktopDevice
}

export async function revokeDesktopDevice(client: ApiClient, deviceId: string): Promise<void> {
  const res = await client.del(`/api/v1/me/desktop/devices/${encodeURIComponent(deviceId)}`)
  if (!res.ok) throw await toApiError(res)
}
