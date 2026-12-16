import { describe, expect, it } from 'vitest'
import type { Message } from '@cubeplex/core'
import {
  buildUnifiedDiffPreview,
  computeLineDiffStats,
  extractTaskFileChanges,
} from '../renderer/src/lib/taskFileChanges'

describe('computeLineDiffStats', () => {
  it('returns zero for identical strings', () => {
    expect(computeLineDiffStats('hello\nworld', 'hello\nworld')).toEqual({
      added: 0,
      removed: 0,
    })
  })

  it('counts added lines when creating from empty string', () => {
    expect(computeLineDiffStats('', 'line 1\nline 2\nline 3\n')).toEqual({
      added: 3,
      removed: 0,
    })
  })

  it('counts removed lines when deleting to empty string', () => {
    expect(computeLineDiffStats('a\nb\n', '')).toEqual({
      added: 0,
      removed: 2,
    })
  })

  it('computes minimal diff for replacements and insertions', () => {
    const before = ['const a = 1', 'const b = 2', 'const c = 3'].join('\n')
    const after = ['const a = 1', 'const b = 20', 'const c = 3', 'const d = 4'].join('\n')
    expect(computeLineDiffStats(before, after)).toEqual({
      added: 2,
      removed: 1,
    })
  })

  it('handles large inputs via multiset fallback without failing', () => {
    const before = Array.from({ length: 600 }, (_, i) => `line-${i}`).join('\n')
    const after = Array.from({ length: 600 }, (_, i) =>
      i % 100 === 0 ? `changed-${i}` : `line-${i}`,
    ).join('\n')
    expect(computeLineDiffStats(before, after)).toEqual({
      added: 6,
      removed: 6,
    })
  })
})

describe('buildUnifiedDiffPreview', () => {
  it('renders removed, added, and surrounding context lines', () => {
    const preview = buildUnifiedDiffPreview('a\nb\nc', 'a\nB\nc')
    expect(preview).toBe('  a\n- b\n+ B\n  c')
  })

  it('truncates long diffs beyond maxLines', () => {
    const after = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n')
    const preview = buildUnifiedDiffPreview('', after, 3)
    expect(preview.split('\n')).toEqual(['+ line 0', '+ line 1', '+ line 2', '… (+7 more lines)'])
  })
})

describe('extractTaskFileChanges', () => {
  it('extracts created, modified, and deleted files from tool_call blocks', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            id: 'tc-1',
            name: 'write',
            arguments: {
              path: '/repo/src/newFile.ts',
              content: 'export const x = 1\nexport const y = 2\n',
            },
          },
          {
            type: 'tool_call',
            id: 'tc-2',
            name: 'fs.edit_file',
            arguments: {
              file_path: '/repo/src/app.ts',
              old_string: 'const port = 3000',
              new_string: 'const port = 8080\nconst host = "127.0.0.1"',
            },
          },
          {
            type: 'tool_call',
            id: 'tc-3',
            name: 'delete_file',
            arguments: { path: '/repo/src/legacy.ts' },
          },
          {
            type: 'tool_call',
            id: 'tc-4',
            name: 'read_file',
            arguments: { path: '/repo/README.md' },
          },
        ],
      },
    ]

    const changes = extractTaskFileChanges(messages)
    expect(changes).toHaveLength(3)
    expect(changes[0]).toMatchObject({
      path: '/repo/src/newFile.ts',
      operation: 'created',
      addedLines: 2,
      removedLines: 0,
      toolCallCount: 1,
    })
    expect(changes[1]).toMatchObject({
      path: '/repo/src/app.ts',
      operation: 'modified',
      addedLines: 2,
      removedLines: 1,
      toolCallCount: 1,
    })
    expect(changes[1].diffPreview).toContain('- const port = 3000')
    expect(changes[1].diffPreview).toContain('+ const port = 8080')
    expect(changes[2]).toMatchObject({
      path: '/repo/src/legacy.ts',
      operation: 'deleted',
      addedLines: 0,
      removedLines: 0,
      toolCallCount: 1,
    })
  })

  it('deduplicates repeated edits and keeps created status when a newly created file is edited', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            id: 'tc-1',
            name: 'create_file',
            arguments: { path: 'src/index.ts', content: 'const a = 1\n' },
          },
          {
            type: 'tool_call',
            id: 'tc-2',
            name: 'edit',
            arguments: {
              path: 'src/index.ts',
              old_string: 'const a = 1',
              new_string: 'const a = 2\nconst b = 3',
            },
          },
        ],
      },
    ]

    const changes = extractTaskFileChanges(messages)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      path: 'src/index.ts',
      operation: 'created',
      addedLines: 3,
      removedLines: 1,
      toolCallCount: 2,
    })
  })

  it('skips tool calls whose tool_result returned is_error: true', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            id: 'tc-fail',
            name: 'fs.write_file',
            arguments: { path: '/denied/file.txt', content: 'secret' },
          },
          {
            type: 'tool_call',
            id: 'tc-ok',
            name: 'fs.write_file',
            arguments: { path: '/allowed/file.txt', content: 'ok' },
          },
        ],
      },
      {
        id: 'm2',
        role: 'tool_result',
        tool_call_id: 'tc-fail',
        tool_name: 'fs.write_file',
        content: [{ type: 'text', text: 'Permission denied' }],
        is_error: true,
      },
    ]

    const changes = extractTaskFileChanges(messages)
    expect(changes).toHaveLength(1)
    expect(changes[0].path).toBe('/allowed/file.txt')
  })

  it('supports multi_edit arrays', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            id: 'tc-multi',
            name: 'multi_edit',
            arguments: {
              path: 'src/utils.ts',
              edits: [
                { old_string: 'foo', new_string: 'bar' },
                { old_string: 'baz', new_string: 'qux\nquux' },
              ],
            },
          },
        ],
      },
    ]

    const changes = extractTaskFileChanges(messages)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      path: 'src/utils.ts',
      operation: 'modified',
      addedLines: 3,
      removedLines: 2,
    })
  })
})
