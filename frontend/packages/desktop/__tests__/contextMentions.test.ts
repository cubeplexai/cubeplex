import { describe, expect, it } from 'vitest'
import type { AuthorizedRoot } from '../electron/shared/types'
import {
  buildMessageWithContext,
  detectAtMentionQuery,
  filterContextCandidates,
  type AuthorizedBrowserTab,
  type ContextReference,
  type SelectedSkillChip,
} from '../renderer/src/lib/contextMentions'

describe('detectAtMentionQuery', () => {
  it('detects @ mention at the start of the draft', () => {
    expect(detectAtMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' })
    expect(detectAtMentionQuery('@docs', 5)).toEqual({ start: 0, end: 5, query: 'docs' })
  })

  it('detects @ mention after whitespace or opening punctuation', () => {
    expect(detectAtMentionQuery('Check @repo', 11)).toEqual({ start: 6, end: 11, query: 'repo' })
    expect(detectAtMentionQuery('Compare (@tab', 13)).toEqual({ start: 9, end: 13, query: 'tab' })
    expect(detectAtMentionQuery('Inspect @src and summarize', 12)).toEqual({
      start: 8,
      end: 12,
      query: 'src',
    })
  })

  it('ignores email addresses and closed mentions', () => {
    expect(detectAtMentionQuery('Contact alice@example.com', 25)).toBeNull()
    expect(detectAtMentionQuery('Check @repo and more', 20)).toBeNull()
    expect(detectAtMentionQuery('No mention here', 15)).toBeNull()
    expect(detectAtMentionQuery('', 0)).toBeNull()
  })
})

describe('filterContextCandidates', () => {
  const roots: AuthorizedRoot[] = [
    { id: 'r1', label: 'cubeplex', path: '/Users/dev/work/cubeplex' },
    { id: 'r2', label: '', path: '/Users/dev/Documents/Reports/' },
  ]

  const tabs: AuthorizedBrowserTab[] = [
    {
      tabId: 't1',
      title: 'Pull Request #42 · GitHub',
      url: 'https://github.com/org/repo/pull/42',
      active: true,
    },
    {
      tabId: 't2',
      title: '',
      url: 'https://docs.example.com/guide',
      active: false,
    },
  ]

  it('maps folders and browser tabs into ContextReference items when query is empty', () => {
    const items = filterContextCandidates(roots, tabs, '')
    expect(items).toEqual([
      {
        id: 'folder:r1',
        kind: 'folder',
        label: 'cubeplex',
        detail: '/Users/dev/work/cubeplex',
        value: '/Users/dev/work/cubeplex',
      },
      {
        id: 'folder:r2',
        kind: 'folder',
        label: 'Reports',
        detail: '/Users/dev/Documents/Reports/',
        value: '/Users/dev/Documents/Reports/',
      },
      {
        id: 'tab:t1',
        kind: 'browser_tab',
        label: 'Pull Request #42 · GitHub',
        detail: 'https://github.com/org/repo/pull/42',
        value: 'https://github.com/org/repo/pull/42',
      },
      {
        id: 'tab:t2',
        kind: 'browser_tab',
        label: 'docs.example.com',
        detail: 'https://docs.example.com/guide',
        value: 'https://docs.example.com/guide',
      },
    ])
  })

  it('filters case-insensitively by label, path/url, or kind keyword', () => {
    expect(filterContextCandidates(roots, tabs, 'github').map((i) => i.id)).toEqual(['tab:t1'])
    expect(filterContextCandidates(roots, tabs, 'REPORTS').map((i) => i.id)).toEqual(['folder:r2'])
    expect(filterContextCandidates(roots, tabs, 'folder').map((i) => i.id)).toEqual([
      'folder:r1',
      'folder:r2',
    ])
    expect(filterContextCandidates(roots, tabs, 'tab').map((i) => i.id)).toEqual([
      'tab:t1',
      'tab:t2',
    ])
    expect(filterContextCandidates(roots, tabs, 'nonexistent')).toEqual([])
  })
})

describe('buildMessageWithContext', () => {
  const folderRef: ContextReference = {
    id: 'folder:r1',
    kind: 'folder',
    label: 'cubeplex',
    detail: '/Users/dev/work/cubeplex',
    value: '/Users/dev/work/cubeplex',
  }

  const tabRef: ContextReference = {
    id: 'tab:t1',
    kind: 'browser_tab',
    label: 'PR #42',
    detail: 'https://github.com/org/repo/pull/42',
    value: 'https://github.com/org/repo/pull/42',
  }

  const skill: SelectedSkillChip = {
    id: 'skill-1',
    name: 'code-review',
    command: '/code-review',
  }

  it('returns trimmed draft when no refs or skills are provided', () => {
    expect(buildMessageWithContext('  Hello world  ', [], [])).toBe('Hello world')
  })

  it('prepends selected skill commands without duplicating existing leading commands', () => {
    expect(buildMessageWithContext('Check this diff', [], [skill])).toBe(
      '/code-review Check this diff',
    )
    expect(buildMessageWithContext('/code-review Check this diff', [], [skill])).toBe(
      '/code-review Check this diff',
    )
    expect(
      buildMessageWithContext(
        'Run tests',
        [],
        [
          { id: 's2', name: 'tdd', command: 'tdd' },
          { id: 's3', name: 'tdd', command: '/tdd' },
        ],
      ),
    ).toBe('/tdd Run tests')
  })

  it('appends deduplicated referenced context block for folders and tabs', () => {
    expect(
      buildMessageWithContext('Summarize changes', [folderRef, tabRef, folderRef], [skill]),
    ).toBe(
      [
        '/code-review Summarize changes',
        '',
        '[Referenced context]',
        '- Local folder: cubeplex (/Users/dev/work/cubeplex)',
        '- Browser tab: PR #42 (https://github.com/org/repo/pull/42)',
      ].join('\n'),
    )
  })

  it('handles empty draft with only context references or skills', () => {
    expect(buildMessageWithContext('   ', [folderRef], [])).toBe(
      '[Referenced context]\n- Local folder: cubeplex (/Users/dev/work/cubeplex)',
    )
    expect(buildMessageWithContext('', [], [skill])).toBe('/code-review')
  })
})
