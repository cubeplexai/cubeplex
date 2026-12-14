import { describe, expect, it } from 'vitest'
import type { Artifact, AskQuestion } from '@cubeplex/core'
import {
  buildAskUserPayload,
  canSubmitAskQuestions,
  customInputKey,
} from '../renderer/src/components/HitlCard'
import {
  artifactEntryFile,
  buildArtifactDownloadPath,
  buildArtifactPreviewPath,
  classifyArtifact,
  extractDownloadFilename,
  isOfficeArtifact,
  wrapSandboxedHtml,
} from '../renderer/src/components/ArtifactsPanel'

describe('HitlCard ask_user helpers', () => {
  const singleWithCustom: AskQuestion = {
    key: 'target',
    prompt: 'Select target',
    multi_select: false,
    required: true,
    options: [
      { label: 'Prod', value: 'prod', description: null, allow_input: false },
      { label: 'Custom', value: 'other', description: null, allow_input: true },
    ],
  }

  const multiWithCustom: AskQuestion = {
    key: 'features',
    prompt: 'Select features',
    multi_select: true,
    required: true,
    options: [
      { label: 'Auth', value: 'auth', description: null, allow_input: false },
      { label: 'Other', value: 'custom_opt', description: null, allow_input: true },
    ],
  }

  it('requires non-empty custom text when an allow_input option is chosen in single-select', () => {
    expect(canSubmitAskQuestions([singleWithCustom], { target: 'other' }, {})).toBe(false)
    expect(
      canSubmitAskQuestions(
        [singleWithCustom],
        { target: 'other' },
        { [customInputKey('target', 'other')]: 'staging-eu' },
      ),
    ).toBe(true)
    expect(
      buildAskUserPayload(
        [singleWithCustom],
        { target: 'other' },
        { [customInputKey('target', 'other')]: 'staging-eu' },
      ),
    ).toEqual({ target: 'staging-eu' })
  })

  it('substitutes allow_input values cleanly in multi-select without leaking raw option keys', () => {
    expect(canSubmitAskQuestions([multiWithCustom], { features: ['auth', 'custom_opt'] }, {})).toBe(
      false,
    )
    expect(
      buildAskUserPayload(
        [multiWithCustom],
        { features: ['auth', 'custom_opt'] },
        { [customInputKey('features', 'custom_opt')]: 'billing' },
      ),
    ).toEqual({ features: ['auth', 'billing'] })
  })
})

describe('ArtifactsPanel endpoint & classification helpers', () => {
  const makeArtifact = (overrides: Partial<Artifact>): Artifact => ({
    id: 'art-1',
    conversation_id: 'conv-1',
    name: 'report.md',
    artifact_type: 'document',
    path: 'report.md',
    entry_file: null,
    mime_type: 'text/markdown',
    version: 2,
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
    ...overrides,
  })

  it('builds real preview and download paths and classifies Office artifacts separately', () => {
    const md = makeArtifact({ name: 'notes.md', entry_file: 'dir/notes.md' })
    expect(classifyArtifact(md)).toBe('markdown')
    expect(isOfficeArtifact(md)).toBe(false)
    expect(buildArtifactPreviewPath('conv-1', md)).toBe(
      '/api/v1/conversations/conv-1/artifacts/art-1/preview/v2/dir/notes.md',
    )
    expect(buildArtifactDownloadPath('conv-1', md)).toBe(
      '/api/v1/conversations/conv-1/artifacts/art-1/download?version=2',
    )

    const docx = makeArtifact({
      name: 'proposal.docx',
      path: '/workspace/proposal.docx',
      mime_type: 'application/octet-stream',
    })
    expect(isOfficeArtifact(docx)).toBe(true)
    expect(classifyArtifact(docx)).toBe('office')

    const img = makeArtifact({ name: 'chart.png', artifact_type: 'image', mime_type: 'image/png' })
    expect(classifyArtifact(img)).toBe('image')

    // Extensionless display title with nested sandbox path
    const titledDocx = makeArtifact({
      name: 'Quarterly Proposal',
      path: '/workspace/out/q4-proposal.docx',
      mime_type: null,
    })
    expect(artifactEntryFile(titledDocx)).toBe('q4-proposal.docx')
    expect(isOfficeArtifact(titledDocx)).toBe(true)
    expect(classifyArtifact(titledDocx)).toBe('office')

    expect(
      extractDownloadFilename('attachment; filename="bundle.tar"', 'application/x-tar', titledDocx),
    ).toBe('bundle.tar')
    expect(extractDownloadFilename(null, 'application/x-tar', titledDocx)).toBe(
      'q4-proposal.docx.tar',
    )

    // wrapSandboxedHtml preserves attributes on <head lang="en">
    const wrapped = wrapSandboxedHtml('<html><head lang="en"><title>Hi</title></head></html>')
    expect(wrapped).toMatch(/^<html><head lang="en"><meta http-equiv="Content-Security-Policy"/)
  })
})
