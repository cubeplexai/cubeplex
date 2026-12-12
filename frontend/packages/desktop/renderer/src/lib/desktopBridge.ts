import { createApiClient, type ApiClient } from '@cubeplex/core'
import type { CubeplexDesktopBridge } from '@shared/types'

declare global {
  interface Window {
    cubeplexDesktop?: CubeplexDesktopBridge
  }
}

export function getDesktopBridge(): CubeplexDesktopBridge {
  if (typeof window !== 'undefined' && window.cubeplexDesktop) {
    return window.cubeplexDesktop
  }
  throw new Error('CubePlex Desktop preload bridge is unavailable')
}

export function createDesktopApiClient(
  profileId: string,
  baseUrl: string,
  bridge: CubeplexDesktopBridge,
): ApiClient {
  return createApiClient(baseUrl, {
    authMode: 'bearer',
    getAccessToken: () => bridge.auth.getAccessToken(profileId),
    refreshAccessToken: () => bridge.auth.refreshAccessToken(profileId),
  })
}
