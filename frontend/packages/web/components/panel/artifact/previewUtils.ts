import type { Artifact } from '@cubeplex/core'

export function buildPreviewUrl(
  artifact: Artifact,
  filePath: string,
  version: number | null,
  workspaceId: string,
): string {
  // Version goes in the path (not a query) so relative URLs inside the
  // served HTML — e.g. `<iframe src="slides/01.html">` — automatically
  // pick up the same version prefix when the browser resolves them.
  // Query strings are dropped during relative-URL resolution.
  const v = version ?? artifact.version
  return (
    `/api/v1/ws/${workspaceId}/conversations/${artifact.conversation_id}` +
    `/artifacts/${artifact.id}/preview/v${v}/${filePath}`
  )
}

export const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'])

export const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv', 'ogv', 'm4v'])

export function hasImageExt(filename: string): boolean {
  const dot = filename.lastIndexOf('.')
  if (dot < 0) return false
  return IMAGE_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase())
}

export function hasVideoExt(filename: string): boolean {
  const dot = filename.lastIndexOf('.')
  if (dot < 0) return false
  return VIDEO_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase())
}

export function isVideoArtifact(artifact: Artifact): boolean {
  if ((artifact.artifact_type as string) === 'video') return true
  if (artifact.mime_type?.startsWith('video/')) return true
  const filename = artifact.entry_file || artifact.path.split('/').pop() || ''
  return hasVideoExt(filename)
}

export function buildThumbnailUrl(
  artifact: Artifact,
  workspaceId: string,
  version?: number | null,
): string {
  const base =
    `/api/v1/ws/${workspaceId}/conversations/${artifact.conversation_id}` +
    `/artifacts/${artifact.id}/thumbnail`
  const v = version ?? artifact.version
  return `${base}?version=${v}`
}

export function buildDownloadUrl(
  artifact: Artifact,
  workspaceId: string,
  version?: number | null,
): string {
  const base =
    `/api/v1/ws/${workspaceId}/conversations/${artifact.conversation_id}` +
    `/artifacts/${artifact.id}/download`
  const v = version ?? artifact.version
  return `${base}?version=${v}`
}
