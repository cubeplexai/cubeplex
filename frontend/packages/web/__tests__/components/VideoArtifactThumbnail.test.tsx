import { render, screen, fireEvent } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Artifact } from '@cubeplex/core'
import en from '../../messages/en.json'
import { VideoArtifactCard } from '../../components/chat/VideoArtifactCard'
import { ArtifactLibraryCard } from '../../components/artifacts/ArtifactLibraryCard'

const openArtifact = vi.fn()
const isDeleted = vi.fn(() => false)

vi.mock('@cubeplex/core', () => ({
  usePanelStore: (selector: (state: { openArtifact: typeof openArtifact }) => unknown) =>
    selector({ openArtifact }),
  useArtifactStore: (selector: (state: { isDeleted: typeof isDeleted }) => unknown) =>
    selector({ isDeleted }),
}))

vi.mock('@/hooks/useWorkspaceContext', () => ({
  useWorkspaceContext: () => ({ workspaceId: 'ws-1' }),
}))

vi.mock('@/hooks/usePublishSkill', () => ({
  usePublishSkill: () => ({
    publish: vi.fn(),
    isPublishing: false,
    result: null,
    reset: vi.fn(),
  }),
}))

function renderWithIntl(ui: React.ReactElement): ReturnType<typeof render> {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      {ui}
    </NextIntlClientProvider>,
  )
}

const videoWithThumb: Artifact = {
  id: 'art-vid-1',
  conversation_id: 'conv-1',
  name: 'Product Demo',
  artifact_type: 'video',
  path: '/workspace/demo.mp4',
  entry_file: 'demo.mp4',
  mime_type: 'video/mp4',
  description: null,
  has_thumbnail: true,
  created_at: '2026-12-09T00:00:00Z',
  updated_at: '2026-12-09T00:00:00Z',
  version: 2,
}

const videoWithoutThumb: Artifact = {
  ...videoWithThumb,
  id: 'art-vid-2',
  has_thumbnail: false,
}

describe('VideoArtifactCard', () => {
  beforeEach(() => {
    openArtifact.mockClear()
    isDeleted.mockReturnValue(false)
  })

  it('renders video thumbnail and play badge, and opens artifact panel on click', () => {
    renderWithIntl(<VideoArtifactCard artifact={videoWithThumb} />)

    const img = screen.getByTestId('video-artifact-thumb')
    expect(img).toHaveAttribute(
      'src',
      '/api/v1/ws/ws-1/conversations/conv-1/artifacts/art-vid-1/thumbnail?version=2',
    )
    expect(screen.getByTestId('video-artifact-play-badge')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('video-artifact-preview-art-vid-1'))
    expect(openArtifact).toHaveBeenCalledWith('conv-1', 'art-vid-1')
  })

  it('uses a native preview button with download link as a sibling (no nested interactive)', () => {
    renderWithIntl(<VideoArtifactCard artifact={videoWithThumb} />)
    const previewBtn = screen.getByTestId('video-artifact-preview-art-vid-1')
    const downloadLink = screen.getByRole('link', { name: 'Download' })
    expect(previewBtn.tagName).toBe('BUTTON')
    expect(previewBtn.contains(downloadLink)).toBe(false)
  })

  it('recovers thumbnail when artifact version bumps after a previous load error', () => {
    const { rerender } = renderWithIntl(<VideoArtifactCard artifact={videoWithThumb} />)
    fireEvent.error(screen.getByTestId('video-artifact-thumb'))
    expect(screen.queryByTestId('video-artifact-thumb')).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <VideoArtifactCard artifact={{ ...videoWithThumb, version: 3 }} />
      </NextIntlClientProvider>,
    )
    expect(screen.getByTestId('video-artifact-thumb')).toHaveAttribute(
      'src',
      '/api/v1/ws/ws-1/conversations/conv-1/artifacts/art-vid-1/thumbnail?version=3',
    )
  })

  it('falls back to ArtifactCard when has_thumbnail is false or thumbnail fails to load', () => {
    renderWithIntl(<VideoArtifactCard artifact={videoWithoutThumb} />)
    expect(screen.queryByTestId('video-artifact-thumb')).not.toBeInTheDocument()
    expect(screen.getByText('Product Demo')).toBeInTheDocument()
  })

  it('falls back to ArtifactCard on thumbnail image error', () => {
    renderWithIntl(<VideoArtifactCard artifact={videoWithThumb} />)
    fireEvent.error(screen.getByTestId('video-artifact-thumb'))
    expect(screen.queryByTestId('video-artifact-thumb')).not.toBeInTheDocument()
    expect(screen.getByText('Product Demo')).toBeInTheDocument()
  })
})

describe('ArtifactLibraryCard (video thumbnails)', () => {
  beforeEach(() => {
    openArtifact.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders video thumbnail with play badge without calling /files?filter=image', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    renderWithIntl(
      <ArtifactLibraryCard artifact={videoWithThumb} workspaceId="ws-1" onDelete={vi.fn()} />,
    )

    const img = screen.getByTestId('artifact-card-thumb')
    expect(img).toHaveAttribute(
      'src',
      '/api/v1/ws/ws-1/conversations/conv-1/artifacts/art-vid-1/thumbnail?version=2',
    )
    expect(screen.getByTestId('artifact-card-video-badge')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to placeholder icon when thumbnail fails or is unavailable', () => {
    renderWithIntl(
      <ArtifactLibraryCard artifact={videoWithThumb} workspaceId="ws-1" onDelete={vi.fn()} />,
    )
    fireEvent.error(screen.getByTestId('artifact-card-thumb'))
    expect(screen.queryByTestId('artifact-card-thumb')).not.toBeInTheDocument()
    expect(screen.queryByTestId('artifact-card-video-badge')).not.toBeInTheDocument()
  })
})
