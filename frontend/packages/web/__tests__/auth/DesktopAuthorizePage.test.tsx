import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  DesktopAuthorizePage,
  isSafeDesktopRedirectUrl,
  isValidDesktopRedirectUri,
} from '@/components/auth/DesktopAuthorizePage'

const replaceMock = vi.fn()
let currentSearchParams = new URLSearchParams()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock }),
  useSearchParams: () => currentSearchParams,
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))

const VALID_CHALLENGE = 'a'.repeat(43)

function setParams(params: Record<string, string>) {
  currentSearchParams = new URLSearchParams(params)
}

describe('DesktopAuthorizePage', () => {
  afterEach(() => {
    cleanup()
    replaceMock.mockReset()
    vi.restoreAllMocks()
  })

  it('validates redirect_uri strictly against cubeplex:// and 127.0.0.1 unprivileged loopback callbacks', () => {
    expect(isValidDesktopRedirectUri('cubeplex://auth/callback')).toBe(true)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:1024/callback')).toBe(true)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:43123/callback')).toBe(true)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:65535/callback')).toBe(true)
    expect(isValidDesktopRedirectUri('http://localhost:8765/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:0/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:80/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:1023/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('http://127.0.0.1:70000/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('https://evil.example.com/callback')).toBe(false)
    expect(isValidDesktopRedirectUri('javascript:alert(1)')).toBe(false)
    expect(isSafeDesktopRedirectUrl('cubeplex://auth/callback?code=abc&state=xyz')).toBe(true)
    expect(isSafeDesktopRedirectUrl('http://127.0.0.1:43123/callback?code=abc&state=xyz')).toBe(
      true,
    )
    expect(isSafeDesktopRedirectUrl('http://localhost:8765/callback?code=abc&state=xyz')).toBe(
      false,
    )
    expect(isSafeDesktopRedirectUrl('https://evil.example.com/?code=abc')).toBe(false)
  })

  it('rejects invalid query params without calling the API', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    setParams({
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
      redirect_uri: 'https://evil.example.com/callback',
      state: 'st-1',
    })

    render(<DesktopAuthorizePage />)
    expect(screen.getByText('invalidParams')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('redirects unauthenticated users to /login preserving the full authorize URL', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    setParams({
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
      redirect_uri: 'cubeplex://auth/callback',
      state: 'st-unauth',
    })

    render(<DesktopAuthorizePage />)
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledTimes(1)
    })
    const target = replaceMock.mock.calls[0][0] as string
    expect(target.startsWith('/login?next=')).toBe(true)
    const decodedNext = decodeURIComponent(target.slice('/login?next='.length))
    expect(decodedNext).toContain('/auth/desktop/authorize?')
    expect(decodedNext).toContain('state=st-unauth')
  })

  it('handles multi-org ambiguous_org by letting the user select an org and retrying', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'usr-1',
            email: 'chris@cubeplex.ai',
            display_name: 'Chris',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error_code: 'ambiguous_org',
            message: 'Multiple orgs',
            data: { org_ids: ['org-alpha', 'org-beta'] },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            redirect_url: 'cubeplex://auth/callback?code=code-1&state=st-multi',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)
    setParams({
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
      redirect_uri: 'cubeplex://auth/callback',
      state: 'st-multi',
    })

    render(<DesktopAuthorizePage />)
    await waitFor(() => {
      expect(screen.getByText('authorizeButton')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('authorizeButton'))

    await waitFor(() => {
      expect(screen.getByText('selectOrgTitle')).toBeTruthy()
    })

    fireEvent.click(screen.getByDisplayValue('org-beta'))
    fireEvent.click(screen.getByText('authorizeButton'))

    await waitFor(() => {
      expect(screen.getByText('authorizedTitle')).toBeTruthy()
    })

    const thirdCallBody = JSON.parse(String(fetchMock.mock.calls[2][1]?.body))
    expect(thirdCallBody.org_id).toBe('org-beta')
    const openLink = screen.getByText('openDesktopApp').closest('a')
    expect(openLink?.getAttribute('href')).toBe(
      'cubeplex://auth/callback?code=code-1&state=st-multi',
    )
  })
})
