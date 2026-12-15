import { getToolCalls, type Message } from '@cubeplex/core'

export type TaskFileOperation = 'created' | 'modified' | 'deleted'

export interface LineDiffStats {
  added: number
  removed: number
}

export interface TaskFileChange {
  path: string
  operation: TaskFileOperation
  addedLines: number
  removedLines: number
  diffPreview?: string
  toolCallCount: number
}

const WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'create_file',
  'fs.write_file',
  'fs.write_bytes',
  'fs_write',
  'save_file',
  'make_file',
])

const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'fs.edit_file',
  'fs_edit',
  'str_replace',
  'replace_in_file',
  'patch_file',
  'multi_edit',
])

const DELETE_TOOLS = new Set([
  'delete',
  'delete_file',
  'remove_file',
  'fs.delete_file',
  'fs.remove_file',
  'rm',
])

const MAX_DP_CELLS = 200_000
const DEFAULT_MAX_PREVIEW_LINES = 40

function splitLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  if (!trimmed && normalized === '\n') return ['']
  return trimmed.split('\n')
}

function lcsDiffStats(a: string[], b: string[]): LineDiffStats {
  const m = a.length
  const n = b.length
  const dp = new Uint32Array((m + 1) * (n + 1))
  const stride = n + 1

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
      } else {
        const down = dp[(i + 1) * stride + j]
        const right = dp[i * stride + (j + 1)]
        dp[i * stride + j] = down >= right ? down : right
      }
    }
  }

  const lcs = dp[0]
  return {
    removed: m - lcs,
    added: n - lcs,
  }
}

function multisetDiffStats(a: string[], b: string[]): LineDiffStats {
  const counts = new Map<string, number>()
  for (const line of a) {
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let matched = 0
  for (const line of b) {
    const remaining = counts.get(line) ?? 0
    if (remaining > 0) {
      counts.set(line, remaining - 1)
      matched += 1
    }
  }
  return {
    removed: a.length - matched,
    added: b.length - matched,
  }
}

export function computeLineDiffStats(before: string, after: string): LineDiffStats {
  if (before === after) return { added: 0, removed: 0 }
  const a = splitLines(before)
  const b = splitLines(after)
  if (a.length === 0) return { added: b.length, removed: 0 }
  if (b.length === 0) return { added: 0, removed: a.length }

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
  }
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }

  const sliceA = a.slice(start, endA + 1)
  const sliceB = b.slice(start, endB + 1)
  if (sliceA.length === 0) return { added: sliceB.length, removed: 0 }
  if (sliceB.length === 0) return { added: 0, removed: sliceA.length }

  if (sliceA.length * sliceB.length <= MAX_DP_CELLS) {
    return lcsDiffStats(sliceA, sliceB)
  }
  return multisetDiffStats(sliceA, sliceB)
}

export function buildUnifiedDiffPreview(
  before: string,
  after: string,
  maxLines = DEFAULT_MAX_PREVIEW_LINES,
): string {
  const a = splitLines(before)
  const b = splitLines(after)
  if (a.length === 0 && b.length === 0) return ''

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
  }
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }

  const out: string[] = []
  if (start > 0) {
    out.push(`  ${a[start - 1]}`)
  }
  for (let i = start; i <= endA; i += 1) {
    out.push(`- ${a[i]}`)
  }
  for (let j = start; j <= endB; j += 1) {
    out.push(`+ ${b[j]}`)
  }
  if (endA + 1 < a.length) {
    out.push(`  ${a[endA + 1]}`)
  }

  if (out.length <= maxLines) return out.join('\n')
  const truncated = out.slice(0, maxLines)
  truncated.push(`… (+${out.length - maxLines} more lines)`)
  return truncated.join('\n')
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return null
}

function readOptionalStringField(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string') return val
  }
  return null
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase()
}

function extractPath(args: Record<string, unknown>): string | null {
  const raw = readStringField(args, [
    'path',
    'file_path',
    'filepath',
    'target_file',
    'target_path',
    'filename',
  ])
  return raw ? raw.trim() : null
}

function extractEditPairs(args: Record<string, unknown>): Array<{ before: string; after: string }> {
  const edits = args.edits
  if (Array.isArray(edits)) {
    const pairs: Array<{ before: string; after: string }> = []
    for (const item of edits) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const before =
        readOptionalStringField(rec, ['old_string', 'old_str', 'old_text', 'search', 'before']) ??
        ''
      const after =
        readOptionalStringField(rec, ['new_string', 'new_str', 'new_text', 'replace', 'after']) ??
        ''
      if (before !== '' || after !== '') {
        pairs.push({ before, after })
      }
    }
    if (pairs.length > 0) return pairs
  }

  const before = readOptionalStringField(args, [
    'old_string',
    'old_str',
    'old_text',
    'search',
    'before',
  ])
  const after = readOptionalStringField(args, [
    'new_string',
    'new_str',
    'new_text',
    'replace',
    'after',
  ])
  if (before !== null || after !== null) {
    return [{ before: before ?? '', after: after ?? '' }]
  }
  return []
}

function collectFailedToolCallIds(messages: Message[]): Set<string> {
  const failed = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'tool_result' && msg.is_error && msg.tool_call_id) {
      failed.add(msg.tool_call_id)
    }
  }
  return failed
}

function mergeOperation(
  existing: TaskFileOperation,
  incoming: TaskFileOperation,
): TaskFileOperation {
  if (incoming === 'deleted') return 'deleted'
  if (existing === 'created' && incoming === 'modified') return 'created'
  if (existing === 'deleted' && incoming === 'created') return 'modified'
  return incoming
}

export function extractTaskFileChanges(messages: Message[]): TaskFileChange[] {
  const failedIds = collectFailedToolCallIds(messages)
  const byPath = new Map<string, TaskFileChange>()

  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    const toolCalls = getToolCalls(msg)

    for (const tc of toolCalls) {
      if (tc.id && failedIds.has(tc.id)) continue
      const toolName = normalizeToolName(tc.name)
      const args = tc.arguments ?? {}

      const isWrite = WRITE_TOOLS.has(toolName)
      const isEdit = EDIT_TOOLS.has(toolName)
      const isDelete = DELETE_TOOLS.has(toolName)
      if (!isWrite && !isEdit && !isDelete) continue

      const filePath = extractPath(args)
      if (!filePath) continue

      let operation: TaskFileOperation = 'modified'
      let added = 0
      let removed = 0
      let diffPreview: string | undefined

      if (isDelete) {
        operation = 'deleted'
      } else if (isWrite) {
        operation = byPath.has(filePath) ? 'modified' : 'created'
        const content = readOptionalStringField(args, ['content', 'text', 'data', 'file_text'])
        if (content !== null) {
          const stats = computeLineDiffStats('', content)
          added = stats.added
          removed = stats.removed
          diffPreview = buildUnifiedDiffPreview('', content)
        }
      } else if (isEdit) {
        operation = 'modified'
        const pairs = extractEditPairs(args)
        const previews: string[] = []
        for (const pair of pairs) {
          const stats = computeLineDiffStats(pair.before, pair.after)
          added += stats.added
          removed += stats.removed
          const preview = buildUnifiedDiffPreview(pair.before, pair.after)
          if (preview) previews.push(preview)
        }
        if (previews.length > 0) {
          diffPreview = previews.join('\n---\n')
        }
      }

      const existing = byPath.get(filePath)
      if (existing) {
        existing.operation = mergeOperation(existing.operation, operation)
        existing.addedLines += added
        existing.removedLines += removed
        existing.toolCallCount += 1
        if (diffPreview) {
          existing.diffPreview = diffPreview
        }
      } else {
        byPath.set(filePath, {
          path: filePath,
          operation,
          addedLines: added,
          removedLines: removed,
          ...(diffPreview ? { diffPreview } : {}),
          toolCallCount: 1,
        })
      }
    }
  }

  return Array.from(byPath.values())
}
