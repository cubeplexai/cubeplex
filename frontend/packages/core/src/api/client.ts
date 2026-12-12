/**
 * ApiClient — wraps fetch with credentials, workspace-path prefixing,
 * CSRF header injection, and a 401 observable.
 *
 * Path-based rules:
 *   - credentials: 'include' on every call (so cookies flow).
 *   - When workspaceId is set, paths are rewritten:
 *       /api/v1/<scoped>...  ->  /api/v1/ws/<wsId>/<scoped>...
 *     Paths starting with /api/v1/auth/ or /api/v1/workspaces are left alone
 *     (workspace-neutral).
 *   - X-CSRF-Token is injected on non-GET methods, read from document.cookie
 *     (CSRF_COOKIE_NAME — defaults to "cubeplex_csrf"; per-worktree override via
 *     NEXT_PUBLIC_CSRF_COOKIE_NAME).
 *
 * 401 observable: any response with status 401 fires all registered
 * onUnauthorized callbacks. Login 400s do NOT fire.
 */

import { CSRF_COOKIE_NAME } from './cookieNames'

export type AuthMode = 'cookie' | 'bearer'

export interface ApiClientConfig {
  /** 'cookie' (web default) sends credentials + X-CSRF-Token; 'bearer' (desktop) sends Authorization: Bearer and omits cookies. */
  authMode?: AuthMode
  /** Async token provider used when authMode === 'bearer'. */
  getAccessToken?: () => Promise<string | null>
  /** Optional single-flight refresh hook called once on 401 before notifying unauthorized handlers. */
  refreshAccessToken?: () => Promise<boolean>
}

export interface ApiClient {
  baseUrl: string
  authMode: AuthMode
  workspaceId: string | null
  setWorkspaceId(id: string | null): void
  locale: string | null
  setLocale(locale: string | null): void
  /** Rewrite a path by injecting the workspace segment when applicable. */
  resolvePath(path: string): string
  /** Low-level fetch wrapper sharing auth headers, credentials mode, and 401 refresh/retry. */
  fetchRaw(
    path: string,
    init?: RequestInit,
    options?: { skipWorkspaceRewrite?: boolean },
  ): Promise<Response>
  getRequestHeaders(method: string): Promise<Record<string, string>>
  refreshSession(): Promise<boolean>
  get(
    path: string,
    options?: { headers?: Record<string, string>; cache?: RequestCache },
  ): Promise<Response>
  post(path: string, body: unknown, signal?: AbortSignal): Promise<Response>
  postRaw(
    path: string,
    body: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response>
  postForm(path: string, form: Record<string, string>): Promise<Response>
  put(path: string, body: unknown): Promise<Response>
  patch(path: string, body: unknown): Promise<Response>
  del(path: string): Promise<Response>
  onUnauthorized(handler: () => void): () => void
  /** Fire all registered onUnauthorized handlers. For streaming endpoints
   * (SSE, file uploads) that bypass `doFetch` but still need 401 to trigger
   * the same redirect-to-login behavior as normal API calls. */
  notifyUnauthorized(): void
}

const WS_NEUTRAL_PREFIXES = [
  '/api/v1/auth/',
  // Social login and the org lookup are pre-login flows under /auth/ — listed
  // explicitly so they're discoverable when reviewing neutral surface area.
  '/api/v1/auth/social/',
  '/api/v1/auth/org-info/',
  // Enterprise SSO's login flow is also pre-login, but it is served by the
  // optional package under the reserved namespace rather than under /auth/.
  '/api/v1/_extensions/cubeplex_ee/sso/',
  '/api/v1/workspaces',
  '/api/v1/admin',
  '/api/v1/shares',
  '/api/v1/me',
  '/api/v1/system',
  '/api/v1/desktop',
]
const SCOPED_ROOT = '/api/v1/'

function isWorkspaceNeutral(path: string): boolean {
  return WS_NEUTRAL_PREFIXES.some((p) =>
    p.endsWith('/')
      ? path.startsWith(p)
      : path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`),
  )
}

function injectWorkspace(path: string, wsId: string): string {
  if (!path.startsWith(SCOPED_ROOT) || isWorkspaceNeutral(path)) return path
  if (path.startsWith(`${SCOPED_ROOT}ws/`)) return path
  return `${SCOPED_ROOT}ws/${wsId}/${path.slice(SCOPED_ROOT.length)}`
}

export function readCookie(name: string): string {
  if (typeof document === 'undefined') return ''
  const match = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`))
  return match ? decodeURIComponent(match.slice(name.length + 1)) : ''
}

function stripTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1
  }
  return end === url.length ? url : url.slice(0, end)
}

export function createApiClient(baseUrl: string, config: ApiClientConfig = {}): ApiClient {
  const normalizedBaseUrl = stripTrailingSlashes(baseUrl)
  const authMode: AuthMode = config.authMode ?? 'cookie'
  let workspaceId: string | null = null
  let locale: string | null = readCookie('NEXT_LOCALE') || null
  let inFlightRefresh: Promise<boolean> | null = null
  let refreshGeneration = 0
  const unauthorizedHandlers = new Set<() => void>()

  const refreshAccessTokenCoalesced = async (attemptGen: number): Promise<boolean> => {
    if (!config.refreshAccessToken) return false
    if (refreshGeneration !== attemptGen) {
      // Another request already completed a refresh after this request started.
      return true
    }
    if (!inFlightRefresh) {
      inFlightRefresh = Promise.resolve(config.refreshAccessToken())
        .then((ok) => {
          if (ok) refreshGeneration += 1
          return ok
        })
        .catch(() => false)
        .finally(() => {
          inFlightRefresh = null
        })
    }
    return inFlightRefresh
  }

  const resolvePath = (path: string): string =>
    workspaceId ? injectWorkspace(path, workspaceId) : path

  const buildCookieHeaders = (
    method: string,
    base: Record<string, string>,
  ): Record<string, string> => {
    const headers: Record<string, string> = { ...base }
    if (locale) headers['Accept-Language'] = locale
    if (method !== 'GET') {
      const csrf = readCookie(CSRF_COOKIE_NAME)
      if (csrf) headers['X-CSRF-Token'] = csrf
    }
    return headers
  }

  const buildBearerHeaders = async (
    base: Record<string, string>,
  ): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { ...base }
    if (locale) headers['Accept-Language'] = locale
    const token = config.getAccessToken ? await config.getAccessToken() : null
    if (token) headers['Authorization'] = `Bearer ${token}`
    return headers
  }

  const toHeaderRecord = (headersInit?: HeadersInit): Record<string, string> => {
    if (!headersInit) return {}
    if (headersInit instanceof Headers) {
      const out: Record<string, string> = {}
      headersInit.forEach((v, k) => {
        out[k] = v
      })
      return out
    }
    if (Array.isArray(headersInit)) {
      return Object.fromEntries(headersInit)
    }
    return { ...headersInit }
  }

  const doFetch = async (
    path: string,
    init: RequestInit,
    options?: { skipWorkspaceRewrite?: boolean },
  ): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase()
    const targetPath = options?.skipWorkspaceRewrite ? path : resolvePath(path)
    const url = `${normalizedBaseUrl}${targetPath}`
    const baseHeaders = toHeaderRecord(init.headers)
    const credentials: RequestCredentials = authMode === 'bearer' ? 'omit' : 'include'

    let res: Response
    if (authMode === 'bearer') {
      const executeBearer = async (): Promise<Response> => {
        const headers = await buildBearerHeaders(baseHeaders)
        return fetch(url, {
          ...init,
          method,
          headers,
          credentials,
        })
      }
      const attemptGen = refreshGeneration
      res = await executeBearer()
      if (res.status === 401 && config.refreshAccessToken) {
        const refreshed = await refreshAccessTokenCoalesced(attemptGen)
        if (refreshed) {
          res = await executeBearer()
        }
      }
    } else {
      // Keep cookie-mode fetch synchronous up to the network call so StrictMode
      // effect deduplication and synchronous fetch assertions observe it immediately.
      const headers = buildCookieHeaders(method, baseHeaders)
      res = await fetch(url, {
        ...init,
        method,
        headers,
        credentials,
      })
    }
    // 401 surfaces everywhere EXCEPT on initial auth/login (which returns 400 for
    // bad creds — 401 from login means cookies are malformed, still valid to fire).
    if (res.status === 401) {
      for (const h of unauthorizedHandlers) h()
    }
    return res
  }

  const client: ApiClient = {
    baseUrl: normalizedBaseUrl,
    authMode,
    get workspaceId() {
      return workspaceId
    },
    setWorkspaceId(id) {
      workspaceId = id
    },
    get locale() {
      return locale
    },
    setLocale(l) {
      locale = l
    },
    resolvePath,
    fetchRaw(path, init = {}, options) {
      return doFetch(path, init, options)
    },
    async getRequestHeaders(method) {
      const m = method.toUpperCase()
      return authMode === 'bearer' ? buildBearerHeaders({}) : buildCookieHeaders(m, {})
    },
    refreshSession() {
      return refreshAccessTokenCoalesced(refreshGeneration)
    },
    get(path, options) {
      return doFetch(path, {
        method: 'GET',
        headers: options?.headers ?? {},
        ...(options?.cache ? { cache: options.cache } : {}),
      })
    },
    post(path, body, signal) {
      return doFetch(path, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
    postRaw(path, body, headers, signal) {
      return doFetch(path, {
        method: 'POST',
        signal,
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
      })
    },
    postForm(path, form) {
      const body = new URLSearchParams(form).toString()
      return doFetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      })
    },
    put(path, body) {
      const isFormData = body instanceof FormData
      return doFetch(path, {
        method: 'PUT',
        headers: isFormData ? {} : { 'Content-Type': 'application/json' },
        body: isFormData ? body : JSON.stringify(body),
      })
    },
    patch(path, body) {
      return doFetch(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
    del(path) {
      return doFetch(path, {
        method: 'DELETE',
        headers: {},
      })
    },
    onUnauthorized(handler) {
      unauthorizedHandlers.add(handler)
      return () => unauthorizedHandlers.delete(handler)
    },
    notifyUnauthorized() {
      for (const h of unauthorizedHandlers) h()
    },
  }
  return client
}

/**
 * ApiError — preserves the structured `{code, message}` error envelope the
 * backend returns under `detail` so callers can branch on the stable `code`.
 *
 * Falls back to plain `Error` semantics when the body is not JSON.
 */
export class ApiError extends Error {
  status: number
  code: string | null
  detail: unknown
  /**
   * Structured payload from the backend's `data` field on APIException
   * responses. Callers should prefer this over parsing the human-readable
   * `detail` / `details` Python-repr fallback. Shape is per-error_code.
   */
  data: unknown

  constructor(
    message: string,
    status: number,
    code: string | null,
    detail: unknown,
    data: unknown = null,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.detail = detail
    this.data = data
  }
}

export async function fetchWithClient(
  client: ApiClient,
  path: string,
  init: RequestInit,
  options?: { skipWorkspaceRewrite?: boolean },
): Promise<Response> {
  if (typeof client.fetchRaw === 'function') {
    return client.fetchRaw(path, init, options)
  }
  const targetPath = options?.skipWorkspaceRewrite
    ? path
    : typeof client.resolvePath === 'function'
      ? client.resolvePath(path)
      : path
  const res = await fetch(`${client.baseUrl}${targetPath}`, {
    credentials: 'include',
    ...init,
  })
  if (res.status === 401 && typeof client.notifyUnauthorized === 'function') {
    client.notifyUnauthorized()
  }
  return res
}

export async function toApiError(res: Response): Promise<ApiError> {
  const contentType = res.headers.get('content-type')
  if (contentType?.includes('application/json')) {
    let body: {
      message?: string
      error_code?: string
      details?: string
      detail?: string | { code?: string; message?: string; reason?: string }
      data?: unknown
    }
    try {
      body = (await res.json()) as typeof body
    } catch {
      return new ApiError(`HTTP ${res.status}: ${res.statusText}`, res.status, null, null)
    }
    let code: string | null = null
    let message: string | null = null
    let detailFallback: string | undefined
    if (typeof body.detail === 'string') {
      detailFallback = body.detail
    } else if (body.detail && typeof body.detail === 'object') {
      code = body.detail.code ?? null
      message = body.detail.message ?? null
      detailFallback = body.detail.reason
    }
    // Backend's custom APIException handler returns a flat envelope
    // ({status, error_code, message, details, data?}) instead of FastAPI's
    // nested `detail.code` shape. Surface both so callers can branch on
    // `code`, read the `details` string uniformly via `detail`, and read
    // structured payloads via `data` when available.
    if (!code && typeof body.error_code === 'string') {
      code = body.error_code
    }
    const flatDetails = typeof body.details === 'string' ? body.details : undefined
    if (!detailFallback && flatDetails) {
      detailFallback = flatDetails
    }
    const finalMessage = body.message || message || detailFallback || `HTTP ${res.status}`
    const detailField = body.detail ?? flatDetails ?? null
    const dataField = body.data ?? null
    return new ApiError(finalMessage, res.status, code, detailField, dataField)
  }
  return new ApiError(`HTTP ${res.status}: ${res.statusText}`, res.status, null, null)
}
