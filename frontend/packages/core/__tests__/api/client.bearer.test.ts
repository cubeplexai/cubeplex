import { afterEach, describe, expect, it, vi } from 'vitest'
import { uploadAttachment } from '../../src/api/attachments'
import { createApiClient } from '../../src/api/client'
import { authorizeDesktopClient, listDesktopDevices } from '../../src/api/desktopDevices'
import { streamMessages } from '../../src/api/stream'

function sseResponse(payload: string): Response {
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(payload))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('ApiClient Bearer & multi-server mode', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes trailing slash on baseUrl and sends Bearer token with credentials omit', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = createApiClient('https://selfhosted.example.com///', {
      authMode: 'bearer',
      getAccessToken: async () => 'desktop-jwt-1',
    })
    client.setWorkspaceId('ws-123')

    const devices = await listDesktopDevices(client)
    expect(devices).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://selfhosted.example.com/api/v1/me/desktop/devices')
    expect(init?.credentials).toBe('omit')
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer desktop-jwt-1')
    expect((init?.headers as Record<string, string>)['X-CSRF-Token']).toBeUndefined()
  })

  it('retries once on 401 after refreshAccessToken succeeds without firing onUnauthorized', async () => {
    let token = 'expired-jwt'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const onUnauthorized = vi.fn()
    const refreshAccessToken = vi.fn(async () => {
      token = 'fresh-jwt'
      return true
    })

    const client = createApiClient('https://cloud.cubeplex.ai', {
      authMode: 'bearer',
      getAccessToken: async () => token,
      refreshAccessToken,
    })
    client.onUnauthorized(onUnauthorized)

    const res = await client.get('/api/v1/auth/me')
    expect(res.status).toBe(200)
    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((fetchMock.mock.calls[1][1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer fresh-jwt',
    )
  })

  it('fires onUnauthorized when refresh fails or retry still returns 401', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('Unauthorized', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)

    const onUnauthorized = vi.fn()
    const refreshAccessToken = vi.fn(async () => false)

    const client = createApiClient('https://cloud.cubeplex.ai', {
      authMode: 'bearer',
      getAccessToken: async () => 'bad-jwt',
      refreshAccessToken,
    })
    client.onUnauthorized(onUnauthorized)

    const res = await client.get('/api/v1/auth/me')
    expect(res.status).toBe(401)
    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('forwards Bearer auth and per-turn execution target on streamMessages', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ run_id: 'run-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(sseResponse('event: done\ndata: {"type":"done","run_id":"run-1"}\n\n'))
    vi.stubGlobal('fetch', fetchMock)

    const client = createApiClient('https://cloud.cubeplex.ai', {
      authMode: 'bearer',
      getAccessToken: async () => 'stream-jwt',
    })
    client.setWorkspaceId('ws-1')

    const events = []
    for await (const ev of streamMessages(client, 'conv-1', 'hello', undefined, undefined, {
      execution_target_type: 'desktop_device',
      execution_device_id: 'ddev-12345678901234',
    })) {
      events.push(ev)
    }

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [postUrl, postInit] = fetchMock.mock.calls[0]
    expect(postUrl).toBe('https://cloud.cubeplex.ai/api/v1/ws/ws-1/conversations/conv-1/messages')
    expect(postInit?.credentials).toBe('omit')
    expect((postInit?.headers as Record<string, string>)['Authorization']).toBe('Bearer stream-jwt')
    const body = JSON.parse(String(postInit?.body))
    expect(body.execution_target_type).toBe('desktop_device')
    expect(body.execution_device_id).toBe('ddev-12345678901234')

    const [sseUrl, sseInit] = fetchMock.mock.calls[1]
    expect(sseUrl).toBe(
      'https://cloud.cubeplex.ai/api/v1/ws/ws-1/conversations/conv-1/runs/run-1/stream',
    )
    expect(sseInit?.credentials).toBe('omit')
    expect((sseInit?.headers as Record<string, string>)['Authorization']).toBe('Bearer stream-jwt')
    expect(events.length).toBeGreaterThanOrEqual(1)
  })

  it('authorizes desktop client over cookie mode without workspace rewrite', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ redirect_url: 'cubeplex://auth/callback?code=c&state=s' }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const client = createApiClient('')
    client.setWorkspaceId('ws-1')
    const out = await authorizeDesktopClient(client, {
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      redirect_uri: 'cubeplex://auth/callback',
      state: 's',
    })
    expect(out.redirect_url).toBe('cubeplex://auth/callback?code=c&state=s')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/auth/desktop/authorize')
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe('include')
  })

  it('keeps /api/v1/memory workspace-scoped while leaving /api/v1/me neutral', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(JSON.stringify({}), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = createApiClient('https://cloud.cubeplex.ai', {
      authMode: 'bearer',
      getAccessToken: async () => 'tok',
    })
    client.setWorkspaceId('ws-99')

    await client.get('/api/v1/memory')
    await client.get('/api/v1/memory?scope=personal')
    await client.get('/api/v1/me/desktop/devices')

    expect(fetchMock.mock.calls[0][0]).toBe('https://cloud.cubeplex.ai/api/v1/ws/ws-99/memory')
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://cloud.cubeplex.ai/api/v1/ws/ws-99/memory?scope=personal',
    )
    expect(fetchMock.mock.calls[2][0]).toBe('https://cloud.cubeplex.ai/api/v1/me/desktop/devices')
  })

  it('coalesces concurrent 401 refreshes into a single refreshAccessToken call', async () => {
    let token = 'stale-jwt'
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization
      if (auth === 'Bearer stale-jwt') {
        return new Response('Unauthorized', { status: 401 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    let resolveRefresh!: (v: boolean) => void
    const refreshAccessToken = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRefresh = (ok: boolean) => {
            if (ok) token = 'fresh-jwt'
            resolve(ok)
          }
        }),
    )

    const client = createApiClient('https://cloud.cubeplex.ai', {
      authMode: 'bearer',
      getAccessToken: async () => token,
      refreshAccessToken,
    })

    const p1 = client.get('/api/v1/workspaces')
    const p2 = client.get('/api/v1/auth/me')
    await vi.waitFor(() => expect(refreshAccessToken).toHaveBeenCalledTimes(1))
    resolveRefresh(true)

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
  })

  it('uploads attachments using baseUrl, Bearer auth, credentials omit, and 401 refresh retry', async () => {
    let token = 'expired-upload-jwt'
    const calls: Array<{ url: string; headers: Record<string, string>; withCredentials: boolean }> =
      []

    class FakeXHR {
      status = 200
      responseText = ''
      withCredentials = true
      upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      private _url = ''
      private _headers: Record<string, string> = {}

      open(_method: string, url: string) {
        this._url = url
      }
      setRequestHeader(k: string, v: string) {
        this._headers[k] = v
      }
      send() {
        calls.push({
          url: this._url,
          headers: { ...this._headers },
          withCredentials: this.withCredentials,
        })
        if (this._headers.Authorization === 'Bearer expired-upload-jwt') {
          this.status = 401
          this.responseText = JSON.stringify({ detail: 'Unauthorized' })
        } else {
          this.status = 200
          this.responseText = JSON.stringify({ id: 'att-1', filename: 'a.txt' })
        }
        queueMicrotask(() => this.onload?.())
      }
      abort() {
        this.onabort?.()
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXHR)

    const refreshAccessToken = vi.fn(async () => {
      token = 'fresh-upload-jwt'
      return true
    })
    const client = createApiClient('https://selfhosted.example.com/', {
      authMode: 'bearer',
      getAccessToken: async () => token,
      refreshAccessToken,
    })
    client.setWorkspaceId('ws-7')

    const file = new File(['hello'], 'a.txt', { type: 'text/plain' })
    const dto = await uploadAttachment(client, 'conv-9', file)

    expect(dto.id).toBe('att-1')
    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(
      'https://selfhosted.example.com/api/v1/ws/ws-7/conversations/conv-9/attachments',
    )
    expect(calls[0].withCredentials).toBe(false)
    expect(calls[0].headers.Authorization).toBe('Bearer expired-upload-jwt')
    expect(calls[1].headers.Authorization).toBe('Bearer fresh-upload-jwt')
  })
})
