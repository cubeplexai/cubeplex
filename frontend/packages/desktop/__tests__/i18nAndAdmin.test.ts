import { describe, expect, it } from 'vitest'
import { isOrgAdmin, MESSAGES, t } from '../renderer/src/lib/i18n'

describe('i18n and admin helpers', () => {
  it('keeps en and zh message keys in full parity', () => {
    const enKeys = Object.keys(MESSAGES.en).sort()
    const zhKeys = Object.keys(MESSAGES.zh).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(t('en', 'newChat')).toBe('New Chat')
    expect(t('zh', 'newChat')).toBe('新对话')
  })

  it('detects org admin and owner roles accurately', () => {
    expect(isOrgAdmin(null)).toBe(false)
    expect(
      isOrgAdmin({
        id: 'u1',
        email: 'a@b.com',
        display_name: 'A',
        avatar_url: null,
        avatar_seed: null,
        avatar_kind: null,
        avatar_style: null,
        language: 'en',
        is_verified: true,
        org_memberships: [{ org_id: 'o1', role: 'member' }],
      }),
    ).toBe(false)
    expect(
      isOrgAdmin({
        id: 'u2',
        email: 'admin@b.com',
        display_name: 'Admin',
        avatar_url: null,
        avatar_seed: null,
        avatar_kind: null,
        avatar_style: null,
        language: 'en',
        is_verified: true,
        org_memberships: [{ org_id: 'o1', role: 'admin' }],
      }),
    ).toBe(true)
    expect(
      isOrgAdmin({
        id: 'u3',
        email: 'owner@b.com',
        display_name: 'Owner',
        avatar_url: null,
        avatar_seed: null,
        avatar_kind: null,
        avatar_style: null,
        language: 'en',
        is_verified: true,
        org_memberships: [{ org_id: 'o1', role: 'owner' }],
      }),
    ).toBe(true)
  })
})
