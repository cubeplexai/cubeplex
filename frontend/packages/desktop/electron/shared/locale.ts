import type { DesktopLocale } from './types'

/**
 * Resolve the UI locale from OS preferred language tags (BCP 47, ordered by priority).
 * Matches the first supported language; falls back to English ('en') when none match.
 */
export function resolveSystemLocale(
  preferredLanguages: readonly string[] | null | undefined,
): DesktopLocale {
  if (!preferredLanguages || preferredLanguages.length === 0) {
    return 'en'
  }
  for (const raw of preferredLanguages) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim().toLowerCase()
    if (!tag) continue
    if (tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_')) {
      return 'zh'
    }
    if (tag === 'en' || tag.startsWith('en-') || tag.startsWith('en_')) {
      return 'en'
    }
  }
  return 'en'
}
