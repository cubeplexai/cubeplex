// frontend/packages/core/src/types/artifact.ts
export interface Artifact {
  id: string
  conversation_id: string
  name: string
  artifact_type: 'file' | 'website' | 'code' | 'document' | 'image' | 'video' | 'data' | 'skill'
  path: string
  entry_file?: string | null
  mime_type?: string | null
  description?: string | null
  has_thumbnail?: boolean
  created_at: string
  updated_at: string
  version: number
}

export interface ArtifactVersion {
  id: string
  artifact_id: string
  version: number
  name: string
  description?: string | null
  path: string
  entry_file?: string | null
  mime_type?: string | null
  has_thumbnail?: boolean
  created_at: string
}
