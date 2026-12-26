import { describe, expect, it } from 'vitest'
import { resolveSystemLocale } from '../electron/shared/locale'
import { MESSAGES } from '../renderer/src/lib/i18n'
import { EXTENDED_MESSAGES, te } from '../renderer/src/lib/i18nExtended'

describe('desktop i18n parity', () => {
  it('keeps MESSAGES.en and MESSAGES.zh in full parity with no empty values', () => {
    const enKeys = Object.keys(MESSAGES.en).sort()
    const zhKeys = Object.keys(MESSAGES.zh).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(enKeys.length).toBeGreaterThan(0)

    for (const key of enKeys) {
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en]
      const zhVal = MESSAGES.zh[key as keyof typeof MESSAGES.zh]
      expect(enVal.trim(), `MESSAGES.en.${key} must not be empty`).not.toBe('')
      expect(zhVal.trim(), `MESSAGES.zh.${key} must not be empty`).not.toBe('')
    }
  })

  it('keeps EXTENDED_MESSAGES.en and EXTENDED_MESSAGES.zh in full parity with no empty values', () => {
    const enKeys = Object.keys(EXTENDED_MESSAGES.en).sort()
    const zhKeys = Object.keys(EXTENDED_MESSAGES.zh).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(enKeys.length).toBeGreaterThan(0)

    for (const key of enKeys) {
      const enVal = EXTENDED_MESSAGES.en[key as keyof typeof EXTENDED_MESSAGES.en]
      const zhVal = EXTENDED_MESSAGES.zh[key as keyof typeof EXTENDED_MESSAGES.zh]
      expect(enVal.trim(), `EXTENDED_MESSAGES.en.${key} must not be empty`).not.toBe('')
      expect(zhVal.trim(), `EXTENDED_MESSAGES.zh.${key} must not be empty`).not.toBe('')
    }
  })

  it('has no accidental key collisions between MESSAGES and EXTENDED_MESSAGES', () => {
    const baseKeys = new Set(Object.keys(MESSAGES.en))
    const collisions = Object.keys(EXTENDED_MESSAGES.en).filter((k) => baseKeys.has(k))
    expect(collisions).toEqual([])
  })

  it('resolves extended localized strings via te()', () => {
    expect(te('en', 'localBridge')).toBe('Local Bridge')
    expect(te('zh', 'cloudSandbox')).toBe('云端沙箱')
    expect(te('en', 'toolInput')).toBe('Input')
    expect(te('zh', 'toolOutput')).toBe('输出')
    expect(te('en', 'onboardingTitle')).toBe('Set up CubePlex Desktop')
    expect(te('zh', 'onboardingTitle')).toBe('配置 CubePlex 桌面端')
    expect(te('en', 'notifRunCompleted')).toBe('Response completed')
    expect(te('zh', 'notifRunCompleted')).toBe('回复已完成')
  })

  it('resolves system locale from preferred language list and falls back to en', () => {
    expect(resolveSystemLocale(['zh-Hans-CN', 'en-US'])).toBe('zh')
    expect(resolveSystemLocale(['zh_TW'])).toBe('zh')
    expect(resolveSystemLocale(['en-GB', 'zh-CN'])).toBe('en')
    expect(resolveSystemLocale(['ja-JP', 'zh-Hans'])).toBe('zh')
    expect(resolveSystemLocale(['ja-JP', 'fr-FR', 'ko-KR'])).toBe('en')
    expect(resolveSystemLocale([])).toBe('en')
    expect(resolveSystemLocale(undefined)).toBe('en')
  })
})
