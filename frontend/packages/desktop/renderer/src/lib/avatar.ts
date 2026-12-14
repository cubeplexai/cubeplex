import type { ApiClient } from '@cubeplex/core'

export type AvatarStyle = 'glyphs' | 'notionists' | 'micah' | 'open-peeps' | 'bottts'

const VALID_STYLES = new Set<AvatarStyle>(['glyphs', 'notionists', 'micah', 'open-peeps', 'bottts'])
const SAFE_MEDIA_URL = /^(?:https?:|\/|blob:|data:image\/)/i

export function normalizeAvatarStyle(style: string | null | undefined): AvatarStyle {
  if (style && VALID_STYLES.has(style as AvatarStyle)) {
    return style as AvatarStyle
  }
  return 'glyphs'
}

/**
 * Deterministic pastel colour from an arbitrary seed (matches web `lib/avatar.ts`).
 */
export function avatarColor(seed: string | number | null | undefined): string {
  const s = String(seed ?? '')
  let hash = 5381
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) + hash + s.charCodeAt(i)) & 0xffffffff
  }
  const r = ((hash & 0xff) + 0xcc) >> 1
  const g = (((hash >> 8) & 0xff) + 0xcc) >> 1
  const b = (((hash >> 16) & 0xff) + 0xcc) >> 1
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Resolve a potentially relative media URL (e.g. `/api/v1/avatar/...`) against the
 * active server's base URL. Rejects unsafe schemes like `javascript:` or `data:text/html`.
 */
export function resolveServerMediaUrl(
  rawUrl: string | null | undefined,
  baseUrl: string | null | undefined,
): string | null {
  if (!rawUrl) return null
  const trimmed = rawUrl.trim()
  if (!trimmed || !SAFE_MEDIA_URL.test(trimmed)) return null
  if (trimmed.startsWith('/')) {
    if (!baseUrl) return null
    return `${baseUrl.replace(/\/+$/, '')}${trimmed}`
  }
  return trimmed
}

/**
 * Returns true if the resolved URL points to the active CubePlex server API
 * and therefore benefits from Bearer-authenticated fetching into a blob URL.
 */
export function needsAuthenticatedFetch(
  resolvedUrl: string | null,
  baseUrl: string | null | undefined,
): boolean {
  if (!resolvedUrl || !baseUrl) return false
  if (resolvedUrl.startsWith('blob:') || resolvedUrl.startsWith('data:')) return false
  try {
    const target = new URL(resolvedUrl)
    const server = new URL(baseUrl)
    return target.origin === server.origin && target.pathname.startsWith('/api/')
  } catch {
    return false
  }
}

/**
 * Fetch a same-origin `/api/...` media resource via `apiClient.fetchRaw` so
 * Bearer auth, single-flight 401 refresh, retry, and `credentials: 'omit'` apply.
 */
export async function fetchAuthenticatedMedia(
  apiClient: ApiClient | null | undefined,
  resolvedUrl: string,
  baseUrl: string | null | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  if (
    apiClient &&
    needsAuthenticatedFetch(resolvedUrl, baseUrl) &&
    typeof apiClient.fetchRaw === 'function'
  ) {
    const parsed = new URL(resolvedUrl)
    return apiClient.fetchRaw(
      `${parsed.pathname}${parsed.search}`,
      { method: 'GET', cache: 'no-store', signal },
      { skipWorkspaceRewrite: true },
    )
  }
  return fetch(resolvedUrl, { credentials: 'omit', signal })
}
