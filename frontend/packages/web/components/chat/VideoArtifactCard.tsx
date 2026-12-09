'use client'

import { memo, useCallback, useState } from 'react'
import { Download, Play } from 'lucide-react'
import type { Artifact } from '@cubeplex/core'
import { useArtifactStore, usePanelStore } from '@cubeplex/core'
import { useTranslations } from 'next-intl'

import { ArtifactCard } from './ArtifactCard'
import { buildDownloadUrl, buildThumbnailUrl } from '@/components/panel/artifact/previewUtils'
import { useWorkspaceContext } from '@/hooks/useWorkspaceContext'

interface VideoArtifactCardProps {
  artifact: Artifact
}

function VideoArtifactCardImpl({ artifact }: VideoArtifactCardProps) {
  const t = useTranslations('chatExtras')
  const { workspaceId } = useWorkspaceContext()
  const openPreview = usePanelStore((s) => s.openArtifact)
  const deleted = useArtifactStore((s) => s.isDeleted(artifact.id))
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  const handlePreview = useCallback(() => {
    openPreview(artifact.conversation_id, artifact.id)
  }, [openPreview, artifact.conversation_id, artifact.id])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        handlePreview()
      }
    },
    [handlePreview],
  )

  if (deleted) return null

  const thumbnailUrl = workspaceId ? buildThumbnailUrl(artifact, workspaceId) : null
  const thumbFailed = thumbnailUrl !== null && failedUrl === thumbnailUrl

  if (!workspaceId || !thumbnailUrl || !artifact.has_thumbnail || thumbFailed) {
    return <ArtifactCard artifact={artifact} />
  }

  const downloadUrl = buildDownloadUrl(artifact, workspaceId)

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${t('preview')}: ${artifact.name}`}
      className="group my-2 w-full overflow-hidden rounded-lg border border-border bg-card cursor-pointer
        transition-colors hover:border-primary/30 focus-visible:outline-none focus-visible:ring-2
        focus-visible:ring-ring"
      onClick={handlePreview}
      onKeyDown={handleKeyDown}
      data-testid={`video-artifact-card-${artifact.id}`}
    >
      <div className="relative aspect-video w-full overflow-hidden bg-muted/40">
        {/* eslint-disable-next-line @next/next/no-img-element -- artifact thumbnail is an authed same-origin URL */}
        <img
          src={thumbnailUrl}
          alt={artifact.name}
          loading="lazy"
          onError={() => setFailedUrl(thumbnailUrl)}
          className="size-full object-cover"
          data-testid="video-artifact-thumb"
        />
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15
            transition-colors group-hover:bg-black/25"
          data-testid="video-artifact-play-badge"
        >
          <span
            className="flex size-11 items-center justify-center rounded-full bg-background/85
              text-foreground shadow-sm backdrop-blur-sm transition-transform group-hover:scale-105"
          >
            <Play className="ml-0.5 size-5 fill-current" />
          </span>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{artifact.name}</span>
          {artifact.version > 1 && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              v{artifact.version}
            </span>
          )}
        </div>
        <a
          href={downloadUrl}
          download
          onClick={(e) => e.stopPropagation()}
          title={t('download')}
          aria-label={t('download')}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground
            transition-colors hover:bg-muted hover:text-foreground"
        >
          <Download className="size-3.5" />
        </a>
      </div>
    </div>
  )
}

export const VideoArtifactCard = memo(VideoArtifactCardImpl)
