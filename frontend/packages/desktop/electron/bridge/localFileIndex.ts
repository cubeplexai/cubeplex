import fs from 'node:fs'
import path from 'node:path'
import { isContainedIn, PolicyEngine, resolveCanonicalPath } from './policyEngine'

export const DEFAULT_MAX_DEPTH = 5
export const DEFAULT_MAX_FILES_PER_ROOT = 2000
export const DEFAULT_SEARCH_LIMIT = 30
export const DEFAULT_PREVIEW_MAX_BYTES = 64 * 1024

export const IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'target',
  'release',
])

export interface LocalDirEntry {
  name: string
  path: string
  isDirectory: boolean
  sizeBytes: number
  updatedAt: string
}

export interface LocalFileMatch {
  path: string
  relativePath: string
  rootLabel: string
  name: string
}

export interface LocalFilePreview {
  path: string
  name: string
  content: string
  truncated: boolean
  sizeBytes: number
  encoding: 'utf-8'
}

export interface LocalFileIndexOptions {
  maxDepth?: number
  maxFilesPerRoot?: number
  platform?: NodeJS.Platform
  ignoredDirs?: Iterable<string>
}

/**
 * Detect whether a raw byte buffer looks like binary data (NUL byte or high ratio
 * of non-text ASCII control bytes).
 */
export function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false
  const sampleLen = Math.min(buf.length, 8192)
  let suspicious = 0
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i]
    if (byte === 0) return true
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      suspicious += 1
    }
  }
  return suspicious / sampleLen > 0.1
}

/**
 * Trim any trailing incomplete multi-byte UTF-8 sequence when slicing a buffer
 * at an arbitrary byte cap.
 */
function decodeUtf8Cleanly(buf: Buffer): string {
  let end = buf.length
  if (end > 0) {
    let continuationCount = 0
    let idx = end - 1
    while (idx >= 0 && idx >= end - 4 && (buf[idx] & 0xc0) === 0x80) {
      continuationCount += 1
      idx -= 1
    }
    if (idx >= 0) {
      const lead = buf[idx]
      let expectedLength = 1
      if ((lead & 0xe0) === 0xc0) expectedLength = 2
      else if ((lead & 0xf0) === 0xe0) expectedLength = 3
      else if ((lead & 0xf8) === 0xf0) expectedLength = 4
      if (expectedLength > 1 && continuationCount + 1 < expectedLength) {
        end = idx
      }
    }
  }
  return buf.subarray(0, end).toString('utf-8')
}

/**
 * Score a fuzzy match of `query` against `target`. Returns > 0 on match, 0 on no match.
 */
export function fuzzyMatchScore(query: string, target: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const t = target.toLowerCase()

  if (t === q) return 1000
  if (t.startsWith(q)) return 800 - Math.min(t.length - q.length, 200)

  const substrIdx = t.indexOf(q)
  if (substrIdx >= 0) {
    const prevChar = substrIdx > 0 ? target[substrIdx - 1] : '/'
    const atBoundary =
      substrIdx === 0 ||
      prevChar === '/' ||
      prevChar === '\\' ||
      prevChar === '-' ||
      prevChar === '_' ||
      prevChar === '.'
    return (atBoundary ? 600 : 450) - Math.min(substrIdx, 150)
  }

  let qi = 0
  let score = 0
  let consecutive = 0
  let lastMatchIdx = -2
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      const prevChar = ti > 0 ? target[ti - 1] : '/'
      const isBoundary =
        ti === 0 ||
        prevChar === '/' ||
        prevChar === '\\' ||
        prevChar === '-' ||
        prevChar === '_' ||
        prevChar === '.' ||
        (target[ti] >= 'A' && target[ti] <= 'Z')
      if (ti === lastMatchIdx + 1) {
        consecutive += 1
        score += 12 + consecutive * 4
      } else {
        consecutive = 0
        score += isBoundary ? 16 : 6
      }
      lastMatchIdx = ti
      qi += 1
    }
  }

  if (qi < q.length) return 0
  return Math.max(1, score - Math.floor((t.length - q.length) / 4))
}

export class LocalFileIndex {
  private readonly policy: PolicyEngine
  private readonly maxDepth: number
  private readonly maxFilesPerRoot: number
  private readonly platform: NodeJS.Platform
  private readonly ignoredDirs: ReadonlySet<string>

  constructor(policy: PolicyEngine, opts?: LocalFileIndexOptions) {
    this.policy = policy
    this.maxDepth = Math.max(1, opts?.maxDepth ?? DEFAULT_MAX_DEPTH)
    this.maxFilesPerRoot = Math.max(1, opts?.maxFilesPerRoot ?? DEFAULT_MAX_FILES_PER_ROOT)
    this.platform = opts?.platform ?? process.platform
    this.ignoredDirs = opts?.ignoredDirs
      ? new Set(Array.from(opts.ignoredDirs, (d) => d.toLowerCase()))
      : IGNORED_DIR_NAMES
  }

  private isIgnoredDir(name: string): boolean {
    return this.ignoredDirs.has(name.toLowerCase())
  }

  private isInsideAuthorizedRoot(canonicalPath: string): boolean {
    return this.policy.listRoots().some((root) => {
      try {
        return isContainedIn(canonicalPath, resolveCanonicalPath(root.path), this.platform)
      } catch {
        return false
      }
    })
  }

  private assertAuthorizedPath(rawPath: string): string {
    const decision = this.policy.evaluatePath(rawPath, 'L0')
    if (!decision.allowed || !decision.canonicalPath) {
      throw new Error(decision.reason ?? 'Path access denied by policy')
    }
    if (!this.isInsideAuthorizedRoot(decision.canonicalPath)) {
      throw new Error(`Path is outside authorized folders: ${decision.canonicalPath}`)
    }
    return decision.canonicalPath
  }

  private checkEntryAllowed(entryPath: string, rootCanonical?: string): string | null {
    const decision = this.policy.evaluatePath(entryPath, 'L0')
    if (!decision.allowed || !decision.canonicalPath) return null
    if (rootCanonical) {
      if (!isContainedIn(decision.canonicalPath, rootCanonical, this.platform)) return null
    } else if (!this.isInsideAuthorizedRoot(decision.canonicalPath)) {
      return null
    }
    return decision.canonicalPath
  }

  listDirectory(dirPath: string): LocalDirEntry[] {
    const canonicalDir = this.assertAuthorizedPath(dirPath)
    const dirStat = fs.statSync(canonicalDir)
    if (!dirStat.isDirectory()) {
      throw new Error(`Path is not a directory: ${canonicalDir}`)
    }

    const dirents = fs.readdirSync(canonicalDir, { withFileTypes: true })
    const entries: LocalDirEntry[] = []

    for (const dirent of dirents) {
      const fullPath = path.join(canonicalDir, dirent.name)
      const canonicalEntry = this.checkEntryAllowed(fullPath)
      if (!canonicalEntry) continue

      let stat: fs.Stats
      try {
        stat = fs.statSync(canonicalEntry)
      } catch {
        continue
      }

      const isDirectory = stat.isDirectory()
      if (isDirectory && this.isIgnoredDir(dirent.name)) {
        continue
      }

      entries.push({
        name: dirent.name,
        path: canonicalEntry,
        isDirectory,
        sizeBytes: isDirectory ? 0 : stat.size,
        updatedAt: stat.mtime.toISOString(),
      })
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })

    return entries
  }

  searchFiles(query: string, limit = DEFAULT_SEARCH_LIMIT): LocalFileMatch[] {
    if (this.policy.isKillSwitchActive()) {
      return []
    }
    const safeLimit = Math.max(1, Math.min(limit, 200))
    const trimmedQuery = query.trim()
    const scored: Array<{ match: LocalFileMatch; score: number }> = []

    for (const root of this.policy.listRoots()) {
      let canonicalRoot: string
      try {
        canonicalRoot = this.assertAuthorizedPath(root.path)
      } catch {
        continue
      }

      const rootLabel = root.label.trim() || path.basename(canonicalRoot) || canonicalRoot
      const visitedDirs = new Set<string>([canonicalRoot])
      let filesCollected = 0

      const walk = (currentDir: string, depth: number): void => {
        if (depth > this.maxDepth || filesCollected >= this.maxFilesPerRoot) return
        let dirents: fs.Dirent[]
        try {
          dirents = fs.readdirSync(currentDir, { withFileTypes: true })
        } catch {
          return
        }

        for (const dirent of dirents) {
          if (filesCollected >= this.maxFilesPerRoot) break
          const fullPath = path.join(currentDir, dirent.name)
          const canonicalEntry = this.checkEntryAllowed(fullPath, canonicalRoot)
          if (!canonicalEntry) continue

          let stat: fs.Stats
          try {
            stat = fs.statSync(canonicalEntry)
          } catch {
            continue
          }

          if (stat.isDirectory()) {
            if (this.isIgnoredDir(dirent.name)) continue
            if (depth >= this.maxDepth) continue
            if (visitedDirs.has(canonicalEntry)) continue
            visitedDirs.add(canonicalEntry)
            walk(canonicalEntry, depth + 1)
          } else if (stat.isFile()) {
            filesCollected += 1
            const relativePath = path.relative(canonicalRoot, canonicalEntry).replace(/\\/g, '/')
            if (!trimmedQuery) {
              const depthPenalty = relativePath.split('/').length * 5
              scored.push({
                match: {
                  path: canonicalEntry,
                  relativePath,
                  rootLabel,
                  name: dirent.name,
                },
                score: Math.max(1, 500 - depthPenalty),
              })
            } else {
              const nameScore = fuzzyMatchScore(trimmedQuery, dirent.name)
              const relScore = fuzzyMatchScore(trimmedQuery, relativePath)
              const combined = Math.max(nameScore > 0 ? nameScore + 120 : 0, relScore)
              if (combined > 0) {
                scored.push({
                  match: {
                    path: canonicalEntry,
                    relativePath,
                    rootLabel,
                    name: dirent.name,
                  },
                  score: combined,
                })
              }
            }
          }
        }
      }

      walk(canonicalRoot, 0)
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.match.relativePath.length !== b.match.relativePath.length) {
        return a.match.relativePath.length - b.match.relativePath.length
      }
      return a.match.relativePath.localeCompare(b.match.relativePath, undefined, {
        sensitivity: 'base',
      })
    })

    return scored.slice(0, safeLimit).map((item) => item.match)
  }

  readFilePreview(filePath: string, maxBytes = DEFAULT_PREVIEW_MAX_BYTES): LocalFilePreview {
    const canonicalFile = this.assertAuthorizedPath(filePath)
    const stat = fs.statSync(canonicalFile)
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${canonicalFile}`)
    }

    const safeMaxBytes = Math.max(1, Math.min(maxBytes, 512 * 1024))
    const toRead = Math.min(stat.size, safeMaxBytes)
    const buffer = Buffer.alloc(toRead)

    if (toRead > 0) {
      const fd = fs.openSync(canonicalFile, 'r')
      try {
        let offset = 0
        while (offset < toRead) {
          const bytesRead = fs.readSync(fd, buffer, offset, toRead - offset, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
        }
      } finally {
        fs.closeSync(fd)
      }
    }

    if (isBinaryBuffer(buffer)) {
      throw new Error(`Binary files cannot be previewed: ${path.basename(canonicalFile)}`)
    }

    const truncated = stat.size > safeMaxBytes
    const content = truncated ? decodeUtf8Cleanly(buffer) : buffer.toString('utf-8')

    return {
      path: canonicalFile,
      name: path.basename(canonicalFile),
      content,
      truncated,
      sizeBytes: stat.size,
      encoding: 'utf-8',
    }
  }
}
