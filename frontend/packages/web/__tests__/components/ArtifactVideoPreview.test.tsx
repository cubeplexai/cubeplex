import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Artifact } from '@cubeplex/core'

vi.mock('next/dynamic', () => ({
  default: () => () => null,
}))

import { PreviewContent } from '@/components/panel/artifact/ArtifactPanel'

function makeArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: 'art-video-1',
    conversation_id: 'conv-1',
    name: 'demo.mp4',
    artifact_type: 'file',
    path: '/workspace/demo.mp4',
    entry_file: null,
    mime_type: 'video/mp4',
    description: null,
    version: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

describe('PreviewContent — video artifacts', () => {
  it('renders an inline video player for video artifacts and remounts on version change', () => {
    const { container, rerender } = render(
      <PreviewContent artifact={makeArtifact()} version={null} workspaceId="ws-1" />,
    )
    const videoV1 = container.querySelector('video')
    const sourceV1 = container.querySelector('video > source')
    expect(videoV1).not.toBeNull()
    expect(videoV1).toHaveAttribute('controls')
    expect(videoV1).toHaveAttribute('playsinline')
    expect(sourceV1).toHaveAttribute(
      'src',
      '/api/v1/ws/ws-1/conversations/conv-1/artifacts/art-video-1/preview/v1/demo.mp4',
    )

    rerender(
      <PreviewContent artifact={makeArtifact({ version: 2 })} version={2} workspaceId="ws-1" />,
    )
    const videoV2 = container.querySelector('video')
    const sourceV2 = container.querySelector('video > source')
    expect(videoV2).not.toBe(videoV1)
    expect(sourceV2).toHaveAttribute(
      'src',
      '/api/v1/ws/ws-1/conversations/conv-1/artifacts/art-video-1/preview/v2/demo.mp4',
    )
  })
})
