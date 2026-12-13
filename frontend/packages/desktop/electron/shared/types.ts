export type DesktopPlatform = 'macos' | 'windows'
export type DesktopTheme = 'light' | 'dark' | 'system'
export type DesktopLocale = 'en' | 'zh'

export interface ServerProfile {
  id: string
  label: string
  baseUrl: string
  isDefaultCloud?: boolean
  desktopBridgeEnabled?: boolean
  minDesktopVersion?: string | null
  lastProbedAt?: string | null
}

export interface AuthState {
  authenticated: boolean
  profileId: string
  deviceId: string | null
  sessionId: string | null
  error?: string | null
}

export interface DesktopSettings {
  hideToTrayOnClose: boolean
  theme: DesktopTheme
  locale: DesktopLocale
}

export interface CubeplexDesktopBridge {
  profiles: {
    list(): Promise<{ profiles: ServerProfile[]; activeProfileId: string }>
    add(url: string, label?: string): Promise<ServerProfile>
    switchActive(profileId: string): Promise<void>
    remove(profileId: string): Promise<void>
  }
  auth: {
    getState(): Promise<AuthState>
    startLogin(profileId: string): Promise<void>
    getAccessToken(profileId?: string): Promise<string | null>
    refreshAccessToken(profileId?: string): Promise<boolean>
    logout(profileId?: string): Promise<void>
    onAuthChanged(cb: (state: AuthState) => void): () => void
  }
  settings: {
    get(): Promise<DesktopSettings>
    update(patch: Partial<DesktopSettings>): Promise<DesktopSettings>
  }
  shell: {
    openExternal(url: string): Promise<void>
    revealInFileManager(targetPath: string): Promise<void>
  }
  platform: DesktopPlatform
  appVersion: string
}
