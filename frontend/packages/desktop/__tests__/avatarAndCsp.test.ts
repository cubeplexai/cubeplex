import { describe, expect, it } from 'vitest'
import { buildContentSecurityPolicy, buildMetaContentSecurityPolicy } from '../electron/main/csp'
import {
  avatarColor,
  needsAuthenticatedFetch,
  normalizeAvatarStyle,
  resolveServerMediaUrl,
} from '../renderer/src/lib/avatar'

describe('buildContentSecurityPolicy', () => {
  it('allows https and localhost images in packaged mode and meta CSP', () => {
    const csp = buildContentSecurityPolicy(null)
    expect(csp).toContain("img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*")
    expect(csp).toContain(
      "frame-src 'self' cubeplex-preview: https: http://127.0.0.1:* http://localhost:*",
    )
    expect(csp).toContain("media-src 'self' blob: data:")
    expect(csp).toContain("worker-src 'self' blob:")
    expect(csp).not.toContain("frame-src 'self' blob:")

    const metaCsp = buildMetaContentSecurityPolicy()
    expect(metaCsp).toContain(
      "img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*",
    )
    expect(metaCsp).toContain(
      "frame-src 'self' cubeplex-preview: https: http://127.0.0.1:* http://localhost:*",
    )
    expect(metaCsp).toContain("media-src 'self' blob: data:")
    expect(metaCsp).not.toContain('frame-ancestors')
  })

  it('includes dev server origin in dev mode', () => {
    const csp = buildContentSecurityPolicy('http://localhost:5173')
    expect(csp).toContain(
      "img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:* http://localhost:5173",
    )
  })
})

describe('avatar helpers', () => {
  it('resolves relative server paths against activeProfile baseUrl', () => {
    expect(resolveServerMediaUrl('/api/v1/avatar/u1', 'https://app.cubeplex.ai/')).toBe(
      'https://app.cubeplex.ai/api/v1/avatar/u1',
    )
    expect(resolveServerMediaUrl('https://cdn.example.com/a.png', 'https://app.cubeplex.ai')).toBe(
      'https://cdn.example.com/a.png',
    )
  })

  it('drops unsafe schemes', () => {
    expect(resolveServerMediaUrl('javascript:alert(1)', 'https://app.cubeplex.ai')).toBeNull()
    expect(resolveServerMediaUrl('data:text/html,<script>', 'https://app.cubeplex.ai')).toBeNull()
  })

  it('flags only same-origin /api/ URLs for authenticated blob fetching', () => {
    expect(
      needsAuthenticatedFetch(
        'https://app.cubeplex.ai/api/v1/avatar/u1',
        'https://app.cubeplex.ai',
      ),
    ).toBe(true)
    expect(
      needsAuthenticatedFetch('https://lh3.googleusercontent.com/a/123', 'https://app.cubeplex.ai'),
    ).toBe(false)
    expect(
      needsAuthenticatedFetch('blob:https://app.cubeplex.ai/1', 'https://app.cubeplex.ai'),
    ).toBe(false)
  })

  it('produces deterministic pastel hex colors and safe styles', () => {
    expect(avatarColor('user-123')).toMatch(/^#[0-9a-f]{6}$/)
    expect(avatarColor('user-123')).toBe(avatarColor('user-123'))
    expect(normalizeAvatarStyle('notionists')).toBe('notionists')
    expect(normalizeAvatarStyle('unknown-style')).toBe('glyphs')
    expect(normalizeAvatarStyle(null)).toBe('glyphs')
  })
})
