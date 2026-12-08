import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseSandboxTerminal = vi.hoisted(() => vi.fn())
const mockToastError = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/useSandboxTerminal', () => ({
  useSandboxTerminal: mockUseSandboxTerminal,
}))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) =>
    key === 'stopFailed' ? 'Could not stop this task. Try again.' : key,
}))
vi.mock('sonner', () => ({ toast: { error: mockToastError } }))

vi.stubGlobal('fetch', vi.fn())

import {
  SandboxTerminalView,
  parsePanelTokenExpMs,
} from '@/components/panel/sandbox/SandboxTerminalView'

function makeJwtUrl(expSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const payload = btoa(JSON.stringify({ sid: 'sbx-1', port: 7681, exp: expSeconds }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `https://panel.example/sandbox-panel/${header}.${payload}.sig/`
}

describe('SandboxTerminalView', () => {
  beforeEach(() => {
    mockUseSandboxTerminal.mockReturnValue({
      url: 'https://terminal.example/',
      loading: false,
      error: undefined,
      refresh: vi.fn(),
    })
    mockToastError.mockReset()
    vi.mocked(fetch).mockReset()
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ items: [] }) } as Response)
  })

  it('keeps the terminal loading surface visible until the iframe loads', () => {
    render(<SandboxTerminalView workspaceId="ws-1" />)

    const iframe = screen.getByTitle('Sandbox terminal')
    expect(screen.getByText('Starting terminal…')).toBeInTheDocument()
    expect(iframe).toHaveClass('opacity-0')

    fireEvent.load(iframe)

    expect(screen.queryByText('Starting terminal…')).not.toBeInTheDocument()
    expect(iframe).not.toHaveClass('opacity-0')
  })

  it('renders a Stop button for a running background command', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'btask-1',
            description: 'dev server',
            state: 'running',
            created_at: '2026-09-18T00:00:00+00:00',
            kind: 'command',
            stop_requested_at: null,
            capabilities: { can_stop: true },
          },
        ],
      }),
    } as Response)
    render(<SandboxTerminalView workspaceId="ws-1" conversationId="conv-1" />)
    expect(await screen.findByText('dev server')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop dev server' })).toBeInTheDocument()
  })

  it('hides a terminal task that is only finalizing logs', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'btask-1',
            description: 'finished build',
            state: 'succeeded',
            created_at: '2026-09-18T00:00:00+00:00',
            kind: 'command',
            stop_requested_at: null,
            cleanup_pending: true,
            capabilities: { can_stop: false },
          },
        ],
      }),
    } as Response)

    render(<SandboxTerminalView workspaceId="ws-1" conversationId="conv-1" />)

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/ws/ws-1/conversations/conv-1/background-tasks',
        expect.anything(),
      )
    })
    expect(screen.queryByText('finished build')).not.toBeInTheDocument()
  })

  it('keeps command controls available when terminal startup fails', async () => {
    mockUseSandboxTerminal.mockReturnValue({
      url: undefined,
      loading: false,
      error: new Error('proxy unavailable'),
      refresh: vi.fn(),
    })
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'btask-1',
            description: 'dev server',
            state: 'running',
            created_at: '2026-09-18T00:00:00+00:00',
            kind: 'command',
            stop_requested_at: null,
            capabilities: { can_stop: true },
          },
        ],
      }),
    } as Response)

    render(<SandboxTerminalView workspaceId="ws-1" conversationId="conv-1" />)

    expect(await screen.findByRole('button', { name: 'Stop dev server' })).toBeInTheDocument()
    expect(screen.getByText(/Could not start terminal/)).toBeInTheDocument()
  })

  it('stops a running command through the public task API and refreshes', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'btask-1',
              description: 'dev server',
              state: 'running',
              created_at: new Date().toISOString(),
              kind: 'command',
              stop_requested_at: null,
              capabilities: { can_stop: true },
            },
          ],
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ accepted: true, cleanup_pending: true, task: {} }),
      } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as Response)

    render(<SandboxTerminalView workspaceId="ws-1" conversationId="conv-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop dev server' }))

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/ws/ws-1/conversations/conv-1/background-tasks/btask-1/stop',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })
})

describe('SandboxTerminalView reconnect & keepalive', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockToastError.mockReset()
    vi.mocked(fetch).mockReset()
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ items: [] }),
    } as Response)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes conversation_id to keepalive and shows Reconnect on 404', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    mockUseSandboxTerminal.mockReturnValue({
      url: 'https://terminal.example/',
      loading: false,
      error: undefined,
      refresh,
    })
    vi.mocked(fetch).mockImplementation(async (input) => {
      const reqUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (reqUrl.includes('/browser/keepalive')) {
        return { ok: false, status: 404 } as Response
      }
      return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response
    })

    render(<SandboxTerminalView workspaceId="ws-1" conversationId="conv-1" />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/ws/ws-1/browser/keepalive?conversation_id=conv-1',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(screen.getByText('Terminal session disconnected.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('shows token-expired banner when the panel JWT expires and reconnects on click', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    const expSec = Math.floor(Date.now() / 1000) + 10
    const url = makeJwtUrl(expSec)
    expect(parsePanelTokenExpMs(url)).toBe(expSec * 1000)

    mockUseSandboxTerminal.mockReturnValue({
      url,
      loading: false,
      error: undefined,
      refresh,
    })

    render(<SandboxTerminalView workspaceId="ws-1" />)
    expect(screen.queryByText(/Terminal token expired/)).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500)
    })

    expect(screen.getByText(/Terminal token expired/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('remounts the terminal iframe via refreshRef even when URL is unchanged', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    const refreshRef: { current: (() => Promise<unknown>) | null } = { current: null }
    mockUseSandboxTerminal.mockReturnValue({
      url: 'https://terminal.example/',
      loading: false,
      error: undefined,
      refresh,
    })

    render(<SandboxTerminalView workspaceId="ws-1" refreshRef={refreshRef} />)
    fireEvent.load(screen.getByTitle('Sandbox terminal'))
    expect(screen.queryByText('Starting terminal…')).not.toBeInTheDocument()

    await act(async () => {
      await refreshRef.current?.()
    })

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Starting terminal…')).toBeInTheDocument()
  })
})
