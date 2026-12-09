'use client'

import { useCallback, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { MoreVertical, Download, ExternalLink, Trash2, Play } from 'lucide-react'
import { usePanelStore } from '@cubeplex/core'
import type { Artifact } from '@cubeplex/core'
import { getArtifactIcon } from '@/components/panel/artifact/artifactIcons'
import {
  buildDownloadUrl,
  buildPreviewUrl,
  buildThumbnailUrl,
  isVideoArtifact,
} from '@/components/panel/artifact/previewUtils'
import { useArtifactCover } from '@/components/panel/artifact/useArtifactCover'
import { ArtifactHtmlThumb } from './ArtifactHtmlThumb'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

interface ArtifactLibraryCardProps {
  artifact: Artifact
  workspaceId: string
  onDelete: (artifact: Artifact) => void
}

function isImageArtifact(artifact: Artifact): boolean {
  return artifact.artifact_type === 'image' || (artifact.mime_type?.startsWith('image/') ?? false)
}

function isHtmlArtifact(artifact: Artifact): boolean {
  return artifact.artifact_type === 'website' || artifact.mime_type === 'text/html'
}

export function ArtifactLibraryCard({
  artifact,
  workspaceId,
  onDelete,
}: ArtifactLibraryCardProps): React.ReactElement {
  const t = useTranslations('artifactsPage')
  const openArtifact = usePanelStore((s) => s.openArtifact)
  const Icon = getArtifactIcon(artifact)
  // Carry the artifact id so the conversation page auto-opens its preview panel.
  const conversationHref = `/w/${workspaceId}/conversations/${artifact.conversation_id}?artifact=${artifact.id}`

  const isImage = isImageArtifact(artifact)
  const isVideo = isVideoArtifact(artifact)
  const isHtml = isHtmlArtifact(artifact)
  const cover = useArtifactCover(isImage ? artifact : null, workspaceId)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const fallbackFile = isHtml ? 'index.html' : ''
  const videoThumbUrl =
    isVideo && artifact.has_thumbnail ? buildThumbnailUrl(artifact, workspaceId) : null
  const imageThumbUrl = isImage ? cover.coverUrl : null
  const thumbUrl = imageThumbUrl
    ? imageThumbUrl
    : videoThumbUrl
      ? videoThumbUrl
      : isHtml
        ? buildPreviewUrl(artifact, artifact.entry_file || fallbackFile, null, workspaceId)
        : buildPreviewUrl(artifact, '', null, workspaceId)
  const thumbFailed = failedUrl === thumbUrl
  const showImage = imageThumbUrl !== null && !thumbFailed
  const showVideoThumb = !showImage && videoThumbUrl !== null && !thumbFailed
  const showHtml = !showImage && !showVideoThumb && isHtml

  const handlePreview = useCallback(() => {
    openArtifact(artifact.conversation_id, artifact.id)
  }, [openArtifact, artifact.conversation_id, artifact.id])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Only act when the card itself is focused, not a nested control.
      if (e.target !== e.currentTarget) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        handlePreview()
      }
    },
    [handlePreview],
  )

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={t('preview') + ': ' + artifact.name}
      onClick={handlePreview}
      onKeyDown={handleKeyDown}
      className={cn(
        'group relative flex cursor-pointer flex-col overflow-hidden rounded-xl border border-border',
        'bg-card transition-all hover:border-primary/30 hover:shadow-sm',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
      data-testid={`artifact-card-${artifact.id}`}
    >
      <div className="relative aspect-video w-full overflow-hidden bg-muted/40">
        {showImage || showVideoThumb ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element -- artifact preview is an authed same-origin URL, not a static asset */}
            <img
              src={thumbUrl}
              alt={artifact.name}
              loading="lazy"
              onError={() => setFailedUrl(thumbUrl)}
              className="size-full object-cover"
              data-testid="artifact-card-thumb"
            />
            {showVideoThumb && (
              <div
                className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15"
                data-testid="artifact-card-video-badge"
              >
                <span className="flex size-9 items-center justify-center rounded-full bg-background/85 text-foreground shadow-sm backdrop-blur-sm">
                  <Play className="ml-0.5 size-4 fill-current" />
                </span>
              </div>
            )}
          </>
        ) : showHtml ? (
          <ArtifactHtmlThumb src={thumbUrl} title={artifact.name} />
        ) : (
          <div className="flex size-full items-center justify-center">
            {/* eslint-disable-next-line react-hooks/static-components -- Icon is a component reference from getArtifactIcon */}
            <Icon className="size-8 text-muted-foreground/60" />
          </div>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            onClick={(e) => e.stopPropagation()}
            className="absolute right-2 top-2 rounded-md bg-background/70 p-1 text-muted-foreground
              opacity-0 backdrop-blur-sm transition-opacity hover:bg-background hover:text-foreground
              group-hover:opacity-100 data-[popup-open]:opacity-100"
            aria-label={t('moreActions')}
            data-testid="artifact-card-menu"
          >
            <MoreVertical className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem
              render={<a href={buildDownloadUrl(artifact, workspaceId)} download />}
            >
              <Download className="mr-2 size-4" />
              {t('download')}
            </DropdownMenuItem>
            <DropdownMenuItem render={<Link href={conversationHref} />}>
              <ExternalLink className="mr-2 size-4" />
              {t('openSource')}
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onClick={() => onDelete(artifact)}
              data-testid="artifact-card-delete"
            >
              <Trash2 className="mr-2 size-4" />
              {t('delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {cover.count > 1 && !thumbFailed && (
          <span
            className="absolute bottom-2 right-2 rounded-full bg-background/80 px-1.5
              py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm"
            data-testid="artifact-card-count"
          >
            ×{cover.count}
          </span>
        )}
      </div>
      <div className="min-w-0 p-3">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{artifact.name}</span>
          {artifact.version > 1 && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              v{artifact.version}
            </span>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-xs capitalize text-muted-foreground">
          <span>{artifact.artifact_type}</span>
        </div>
        {artifact.description && (
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground/80">
            {artifact.description}
          </p>
        )}
      </div>
    </div>
  )
}
