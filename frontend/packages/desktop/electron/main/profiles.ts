import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ServerProfile } from '../shared/types'

export const DEFAULT_CLOUD_PROFILE_ID = 'cloud-default'
export const DEFAULT_CLOUD_URL = 'https://cloud.cubeplex.ai'

interface PersistedProfiles {
  activeProfileId: string
  profiles: ServerProfile[]
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid server URL')
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Server URL must use https:// (or http://localhost for local development)')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Server URL must not embed credentials')
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

export interface SystemInfoProbe {
  desktop_bridge_enabled?: boolean
  min_desktop_version?: string | null
}

export class ProfileStore {
  private readonly filePath: string
  private readonly fetchImpl: typeof fetch
  private state: PersistedProfiles

  constructor(dataDir: string, fetchImpl: typeof fetch = fetch) {
    this.filePath = path.join(dataDir, 'profiles.json')
    this.fetchImpl = fetchImpl
    this.state = this.load()
  }

  private defaultState(): PersistedProfiles {
    return {
      activeProfileId: DEFAULT_CLOUD_PROFILE_ID,
      profiles: [
        {
          id: DEFAULT_CLOUD_PROFILE_ID,
          label: 'CubePlex Cloud',
          baseUrl: DEFAULT_CLOUD_URL,
          isDefaultCloud: true,
        },
      ],
    }
  }

  private load(): PersistedProfiles {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<PersistedProfiles>
      if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        const activeId =
          typeof parsed.activeProfileId === 'string' &&
          parsed.profiles.some((p) => p.id === parsed.activeProfileId)
            ? parsed.activeProfileId
            : parsed.profiles[0].id
        return { activeProfileId: activeId, profiles: parsed.profiles }
      }
    } catch {
      // First run or corrupt file — fall back to default cloud profile.
    }
    return this.defaultState()
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), { mode: 0o600 })
  }

  list(): { profiles: ServerProfile[]; activeProfileId: string } {
    return {
      profiles: this.state.profiles.map((p) => ({ ...p })),
      activeProfileId: this.state.activeProfileId,
    }
  }

  getActive(): ServerProfile {
    return (
      this.state.profiles.find((p) => p.id === this.state.activeProfileId) ?? this.state.profiles[0]
    )
  }

  getById(profileId: string): ServerProfile | undefined {
    return this.state.profiles.find((p) => p.id === profileId)
  }

  async probeServer(baseUrl: string): Promise<SystemInfoProbe> {
    const res = await this.fetchImpl(`${baseUrl}/api/v1/system/info`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) {
      throw new Error(`Server probe failed with HTTP ${res.status}`)
    }
    return (await res.json()) as SystemInfoProbe
  }

  async add(rawUrl: string, label?: string): Promise<ServerProfile> {
    const baseUrl = normalizeServerUrl(rawUrl)
    const existing = this.state.profiles.find((p) => p.baseUrl === baseUrl)
    const probe = await this.probeServer(baseUrl)
    const now = new Date().toISOString()

    if (existing) {
      existing.label = label?.trim() || existing.label
      existing.desktopBridgeEnabled = Boolean(probe.desktop_bridge_enabled)
      existing.minDesktopVersion = probe.min_desktop_version ?? null
      existing.lastProbedAt = now
      this.save()
      return { ...existing }
    }

    const parsed = new URL(baseUrl)
    const profile: ServerProfile = {
      id: `srv-${crypto.randomBytes(6).toString('hex')}`,
      label: label?.trim() || parsed.host,
      baseUrl,
      isDefaultCloud: false,
      desktopBridgeEnabled: Boolean(probe.desktop_bridge_enabled),
      minDesktopVersion: probe.min_desktop_version ?? null,
      lastProbedAt: now,
    }
    this.state.profiles.push(profile)
    this.state.activeProfileId = profile.id
    this.save()
    return { ...profile }
  }

  switchActive(profileId: string): ServerProfile {
    const found = this.state.profiles.find((p) => p.id === profileId)
    if (!found) {
      throw new Error(`Unknown server profile: ${profileId}`)
    }
    this.state.activeProfileId = found.id
    this.save()
    return { ...found }
  }

  remove(profileId: string): void {
    const target = this.state.profiles.find((p) => p.id === profileId)
    if (!target) return
    if (target.isDefaultCloud) {
      throw new Error('Default CubePlex Cloud profile cannot be removed')
    }
    this.state.profiles = this.state.profiles.filter((p) => p.id !== profileId)
    if (this.state.activeProfileId === profileId) {
      this.state.activeProfileId = this.state.profiles[0]?.id ?? DEFAULT_CLOUD_PROFILE_ID
    }
    this.save()
  }
}
