import { useEffect, useMemo, useRef, useState } from 'react'
import { Avatar as DicebearAvatar, Style } from '@dicebear/core'
import glyphsDef from '@dicebear/styles/glyphs.json'
import type { ApiClient } from '@cubeplex/core'
import {
  avatarColor,
  needsAuthenticatedFetch,
  normalizeAvatarStyle,
  resolveServerMediaUrl,
  type AvatarStyle,
} from '../lib/avatar'

const GLYPHS_STYLE = new Style(glyphsDef as never)
const STYLE_CACHE = new Map<AvatarStyle, Style<unknown>>([['glyphs', GLYPHS_STYLE]])

const STYLE_LOADERS: Record<AvatarStyle, () => Promise<{ default: unknown }>> = {
  glyphs: async () => ({ default: glyphsDef }),
  notionists: () => import('@dicebear/styles/notionists.json'),
  micah: () => import('@dicebear/styles/micah.json'),
  'open-peeps': () => import('@dicebear/styles/open-peeps.json'),
  bottts: () => import('@dicebear/styles/bottts.json'),
}

const SIZE_MAP: Record<NonNullable<UserAvatarProps['size']>, number> = {
  sm: 24,
  md: 28,
  default: 32,
  lg: 40,
}

const SIZE_CLASS: Record<NonNullable<UserAvatarProps['size']>, string> = {
  sm: 'size-6',
  md: 'size-7',
  default: 'size-8',
  lg: 'size-10',
}

export interface UserAvatarProps {
  src?: string | null
  seed?: string | null
  name?: string | null
  userId?: string | null
  style?: string | null
  size?: 'sm' | 'md' | 'default' | 'lg'
  baseUrl?: string | null
  apiClient?: ApiClient | null
  className?: string
}

export function UserAvatar({
  src,
  seed,
  name,
  userId,
  style,
  size = 'md',
  baseUrl,
  apiClient,
  className = '',
}: UserAvatarProps) {
  const normalizedStyle = normalizeAvatarStyle(style)
  const cachedStyle = STYLE_CACHE.get(normalizedStyle)
  const [loadedStyle, setLoadedStyle] = useState<Style<unknown> | null>(null)

  useEffect(() => {
    if (STYLE_CACHE.has(normalizedStyle)) return
    let cancelled = false
    const loader = STYLE_LOADERS[normalizedStyle] ?? STYLE_LOADERS.glyphs
    void loader()
      .then((mod) => {
        const instance = new Style(mod.default as never)
        STYLE_CACHE.set(normalizedStyle, instance)
        if (!cancelled) setLoadedStyle(instance)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [normalizedStyle])

  const effectiveSeed = seed || userId || name || 'unknown'
  const pixelSize = SIZE_MAP[size]

  const svgDataUri = useMemo(() => {
    const styleInstance = cachedStyle ?? loadedStyle ?? GLYPHS_STYLE
    return new DicebearAvatar(styleInstance, { seed: effectiveSeed, size: pixelSize }).toDataUri()
  }, [effectiveSeed, cachedStyle, loadedStyle, pixelSize])

  const resolvedUrl = useMemo(() => resolveServerMediaUrl(src, baseUrl), [src, baseUrl])
  const shouldAuthFetch = useMemo(
    () => needsAuthenticatedFetch(resolvedUrl, baseUrl),
    [resolvedUrl, baseUrl],
  )

  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [authFetchFailed, setAuthFetchFailed] = useState(false)

  useEffect(() => {
    if (!resolvedUrl || !shouldAuthFetch) {
      setBlobUrl(null)
      setAuthFetchFailed(false)
      return
    }
    let cancelled = false
    let createdUrl: string | null = null
    setAuthFetchFailed(false)

    void (async () => {
      try {
        const headers =
          apiClient && typeof apiClient.getRequestHeaders === 'function'
            ? await apiClient.getRequestHeaders('GET')
            : {}
        const res = await fetch(resolvedUrl, { headers })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        if (cancelled) return
        createdUrl = URL.createObjectURL(blob)
        setBlobUrl(createdUrl)
      } catch {
        if (!cancelled) {
          setBlobUrl(null)
          setAuthFetchFailed(true)
        }
      }
    })()

    return () => {
      cancelled = true
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [resolvedUrl, shouldAuthFetch, apiClient])

  const finalSrc = shouldAuthFetch ? blobUrl : resolvedUrl
  const [realLoaded, setRealLoaded] = useState(false)
  const [realFailed, setRealFailed] = useState(false)
  const realImgRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    setRealLoaded(false)
    setRealFailed(false)
    const el = realImgRef.current
    if (!el || !finalSrc) return
    if (el.complete) {
      if (el.naturalWidth > 0) setRealLoaded(true)
      else setRealFailed(true)
    }
  }, [finalSrc])

  const showReal = Boolean(finalSrc) && !realFailed && !authFetchFailed && realLoaded
  const showGenerated = !showReal

  return (
    <span
      data-slot="user-avatar"
      className={`relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full border border-border/60 ${SIZE_CLASS[size]} ${className}`}
      style={{ backgroundColor: avatarColor(effectiveSeed) }}
    >
      {showGenerated && <img src={svgDataUri} alt="" className="size-full object-cover" />}
      {finalSrc && !realFailed && !authFetchFailed && (
        <img
          ref={realImgRef}
          src={finalSrc}
          alt={name ?? ''}
          onLoad={() => setRealLoaded(true)}
          onError={() => setRealFailed(true)}
          className={`absolute inset-0 size-full object-cover transition-opacity ${
            showReal ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </span>
  )
}
