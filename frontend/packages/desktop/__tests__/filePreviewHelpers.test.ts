import { describe, expect, it } from 'vitest'
import {
  classifyFileByNameAndMime,
  parseCsvRows,
  resolveServerPanelUrl,
} from '../renderer/src/lib/filePreviewHelpers'

describe('filePreviewHelpers', () => {
  it('classifies images, pdf, media, office, markdown, html, csv, and code accurately', () => {
    expect(classifyFileByNameAndMime('chart.png')).toBe('image')
    expect(classifyFileByNameAndMime('photo.WEBP')).toBe('image')
    expect(classifyFileByNameAndMime('report.pdf')).toBe('pdf')
    expect(classifyFileByNameAndMime('demo.mp4')).toBe('video')
    expect(classifyFileByNameAndMime('voice.mp3')).toBe('audio')
    expect(classifyFileByNameAndMime('deck.pptx')).toBe('office')
    expect(classifyFileByNameAndMime('index.html')).toBe('html')
    expect(classifyFileByNameAndMime('README.md')).toBe('markdown')
    expect(classifyFileByNameAndMime('metrics.csv')).toBe('csv')
    expect(classifyFileByNameAndMime('app.tsx')).toBe('code')
    expect(classifyFileByNameAndMime('archive.bin')).toBe('other')
  })

  it('falls back to MIME type when filename has no extension', () => {
    expect(classifyFileByNameAndMime('blob', 'image/png')).toBe('image')
    expect(classifyFileByNameAndMime('blob', 'application/pdf; charset=binary')).toBe('pdf')
    expect(classifyFileByNameAndMime('blob', 'video/webm')).toBe('video')
    expect(classifyFileByNameAndMime('blob', 'audio/mpeg')).toBe('audio')
    expect(classifyFileByNameAndMime('blob', 'text/plain; charset=utf-8')).toBe('code')
  })

  it('resolves relative /sandbox-panel/ URLs against server baseUrl', () => {
    expect(
      resolveServerPanelUrl('/sandbox-panel/jwt123/vnc.html', 'https://app.cubeplex.ai/'),
    ).toBe('https://app.cubeplex.ai/sandbox-panel/jwt123/vnc.html')
    expect(resolveServerPanelUrl('https://other.example/panel', 'https://app.cubeplex.ai')).toBe(
      'https://other.example/panel',
    )
  })

  it('parses RFC-4180 CSV rows including quoted commas and escaped quotes', () => {
    const csv = 'name,note\n"Alice, A.","Says ""hi"""\nBob,Plain'
    expect(parseCsvRows(csv)).toEqual([
      ['name', 'note'],
      ['Alice, A.', 'Says "hi"'],
      ['Bob', 'Plain'],
    ])
  })
})
