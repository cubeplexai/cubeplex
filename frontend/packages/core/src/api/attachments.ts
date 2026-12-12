import type { ApiClient } from './client'
import { toApiError } from './client'
import { CSRF_COOKIE_NAME } from './cookieNames'
import type { AttachmentDto, AttachmentListDto, AttachmentStatus } from '../types/attachment'

const base = (convId: string): string => `/api/v1/conversations/${convId}/attachments`

export interface UploadAttachmentError extends Error {
  errorCode?: string
}

function makeUploadError(message: string, errorCode?: string): UploadAttachmentError {
  const err = new Error(message) as UploadAttachmentError
  err.errorCode = errorCode
  return err
}

export async function uploadAttachment(
  client: ApiClient,
  conversationId: string,
  file: File,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<AttachmentDto> {
  const url = `${client.baseUrl ?? ''}${client.resolvePath(base(conversationId))}`
  const isBearer = client.authMode === 'bearer'

  const sendOnce = async (): Promise<{ status: number; responseText: string }> => {
    const authHeaders =
      isBearer && typeof client.getRequestHeaders === 'function'
        ? await client.getRequestHeaders('POST')
        : null

    const fd = new FormData()
    fd.append('file', file)

    return new Promise<{ status: number; responseText: string }>((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('aborted') as Error & { name: string }
        err.name = 'AbortError'
        reject(err)
        return
      }
      const xhr = new XMLHttpRequest()
      xhr.open('POST', url)
      xhr.withCredentials = !isBearer
      if (authHeaders) {
        for (const [k, v] of Object.entries(authHeaders)) {
          xhr.setRequestHeader(k, v)
        }
      } else if (!isBearer) {
        const csrf = document.cookie
          .split('; ')
          .find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))
          ?.split('=')[1]
        if (csrf) xhr.setRequestHeader('X-CSRF-Token', decodeURIComponent(csrf))
      }

      const abortHandler = () => xhr.abort()
      signal?.addEventListener('abort', abortHandler)
      const cleanup = () => signal?.removeEventListener('abort', abortHandler)

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) onProgress(ev.loaded / ev.total)
      }
      xhr.onload = () => {
        cleanup()
        resolve({ status: xhr.status, responseText: xhr.responseText })
      }
      xhr.onerror = () => {
        cleanup()
        reject(new Error('Network error'))
      }
      xhr.onabort = () => {
        cleanup()
        const err = new Error('aborted') as Error & { name: string }
        err.name = 'AbortError'
        reject(err)
      }
      xhr.send(fd)
    })
  }

  let result = await sendOnce()
  if (result.status === 401 && isBearer && typeof client.refreshSession === 'function') {
    const refreshed = await client.refreshSession()
    if (refreshed) {
      result = await sendOnce()
    }
  }
  if (result.status === 401 && typeof client.notifyUnauthorized === 'function') {
    client.notifyUnauthorized()
  }
  if (result.status >= 200 && result.status < 300) {
    return JSON.parse(result.responseText) as AttachmentDto
  }
  try {
    const body = JSON.parse(result.responseText) as {
      message?: string
      detail?: string
      error_code?: string
    }
    throw makeUploadError(body.message || body.detail || `HTTP ${result.status}`, body.error_code)
  } catch (err) {
    if (err instanceof Error && 'errorCode' in err) throw err
    throw new Error(`HTTP ${result.status}`)
  }
}

export async function listAttachments(
  client: ApiClient,
  conversationId: string,
  status: AttachmentStatus | 'all' = 'all',
): Promise<AttachmentListDto> {
  const url = `${base(conversationId)}?status=${status}`
  const res = await client.get(url)
  if (!res.ok) throw await toApiError(res)
  return res.json() as Promise<AttachmentListDto>
}

export async function deleteAttachment(
  client: ApiClient,
  conversationId: string,
  attachmentId: string,
): Promise<void> {
  const res = await client.del(`${base(conversationId)}/${attachmentId}`)
  if (!res.ok) throw await toApiError(res)
}
