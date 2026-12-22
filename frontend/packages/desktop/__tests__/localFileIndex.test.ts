import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fuzzyMatchScore,
  IGNORED_DIR_NAMES,
  isBinaryBuffer,
  LocalFileIndex,
} from '../electron/bridge/localFileIndex'
import { PolicyEngine } from '../electron/bridge/policyEngine'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('LocalFileIndex', () => {
  it('lists directory entries sorted with directories first and skips ignored directories', () => {
    const root = makeTempDir('cubeplex-lfi-root-')
    fs.mkdirSync(path.join(root, 'src'))
    fs.mkdirSync(path.join(root, 'docs'))
    for (const ignored of IGNORED_DIR_NAMES) {
      fs.mkdirSync(path.join(root, ignored))
      fs.writeFileSync(path.join(root, ignored, 'hidden.ts'), 'export const x = 1\n')
    }
    fs.writeFileSync(path.join(root, 'README.md'), '# Hello\n')
    fs.writeFileSync(path.join(root, 'app.ts'), 'console.log("hi")\n')

    const policy = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    policy.addRoot(root, 'workspace')
    const index = new LocalFileIndex(policy)

    const entries = index.listDirectory(root)
    expect(entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }))).toEqual([
      { name: 'docs', isDirectory: true },
      { name: 'src', isDirectory: true },
      { name: 'app.ts', isDirectory: false },
      { name: 'README.md', isDirectory: false },
    ])
    const readme = entries.find((e) => e.name === 'README.md')
    expect(readme?.sizeBytes).toBe(8)
    expect(readme?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('rejects paths outside authorized roots, managed read-only roots, and sensitive paths', () => {
    const fakeHome = makeTempDir('cubeplex-lfi-home-')
    const root = path.join(fakeHome, 'projects', 'demo')
    const outside = makeTempDir('cubeplex-lfi-outside-')
    const managed = makeTempDir('cubeplex-lfi-managed-')
    const sshDir = path.join(fakeHome, '.ssh')
    fs.mkdirSync(root, { recursive: true })
    fs.mkdirSync(sshDir, { recursive: true })
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'PRIVATE KEY')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside')
    fs.writeFileSync(path.join(managed, 'skill.md'), 'managed')

    // Symlink inside root pointing outside and to sensitive path
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))
    fs.symlinkSync(path.join(sshDir, 'id_rsa'), path.join(root, 'ssh-link'))
    fs.writeFileSync(path.join(root, 'safe.txt'), 'ok')

    const policy = new PolicyEngine({
      homeDir: fakeHome,
      managedReadOnlyRoots: [managed],
    })
    policy.addRoot(root, 'demo')
    const index = new LocalFileIndex(policy)

    expect(() => index.listDirectory(outside)).toThrow()
    expect(() => index.listDirectory(managed)).toThrow()
    expect(() => index.readFilePreview(path.join(outside, 'secret.txt'))).toThrow()
    expect(() => index.readFilePreview(path.join(root, 'escape.txt'))).toThrow()
    expect(() => index.readFilePreview(path.join(root, 'ssh-link'))).toThrow()

    // Escaping symlinks are filtered out of directory listings and search results
    const entries = index.listDirectory(root)
    expect(entries.map((e) => e.name)).toEqual(['safe.txt'])
    const matches = index.searchFiles('safe')
    expect(matches.map((m) => m.name)).toEqual(['safe.txt'])
    expect(index.searchFiles('secret')).toEqual([])
    expect(index.searchFiles('id_rsa')).toEqual([])
  })

  it('fuzzy-searches across multiple roots, ranks matches, and enforces depth and file caps', () => {
    const rootA = makeTempDir('cubeplex-lfi-a-')
    const rootB = makeTempDir('cubeplex-lfi-b-')
    fs.mkdirSync(path.join(rootA, 'src', 'components'), { recursive: true })
    fs.mkdirSync(path.join(rootA, 'node_modules', 'pkg'), { recursive: true })
    fs.mkdirSync(path.join(rootA, 'a', 'b', 'c', 'd', 'e', 'f'), { recursive: true })
    fs.mkdirSync(path.join(rootB, 'notes'), { recursive: true })

    fs.writeFileSync(path.join(rootA, 'src', 'components', 'QuickEntryApp.tsx'), 'export {}')
    fs.writeFileSync(path.join(rootA, 'src', 'quick-helper.ts'), 'export {}')
    fs.writeFileSync(path.join(rootA, 'node_modules', 'pkg', 'QuickEntryApp.tsx'), 'ignored')
    fs.writeFileSync(path.join(rootA, 'a', 'b', 'c', 'd', 'e', 'f', 'too-deep.ts'), 'deep')
    fs.writeFileSync(path.join(rootB, 'notes', 'quick-notes.md'), '# Notes')

    const policy = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    policy.addRoot(rootA, 'repo')
    policy.addRoot(rootB, 'docs')

    const index = new LocalFileIndex(policy, { maxDepth: 3 })
    const matches = index.searchFiles('qea')
    expect(matches.length).toBeGreaterThanOrEqual(1)
    expect(matches[0]).toMatchObject({
      name: 'QuickEntryApp.tsx',
      relativePath: 'src/components/QuickEntryApp.tsx',
      rootLabel: 'repo',
    })

    // Ignored directories and overly deep files are excluded
    expect(index.searchFiles('too-deep')).toEqual([])
    expect(index.searchFiles('QuickEntryApp').length).toBe(1)

    // Cross-root search finds both roots
    const quickMatches = index.searchFiles('quick')
    expect(quickMatches.map((m) => m.rootLabel)).toEqual(expect.arrayContaining(['repo', 'docs']))

    // Max files per root cap is respected
    const cappedIndex = new LocalFileIndex(policy, { maxFilesPerRoot: 1 })
    expect(cappedIndex.searchFiles('').length).toBeLessThanOrEqual(2)

    // Kill switch blocks search
    policy.activateKillSwitch()
    expect(index.searchFiles('quick')).toEqual([])
  })

  it('previews UTF-8 text files, truncates cleanly at multi-byte boundaries, and rejects binaries', () => {
    const root = makeTempDir('cubeplex-lfi-preview-')
    const textPath = path.join(root, 'hello.txt')
    const utf8Path = path.join(root, 'unicode.txt')
    const binPath = path.join(root, 'image.png')

    fs.writeFileSync(textPath, 'line 1\nline 2\n', 'utf-8')
    fs.writeFileSync(utf8Path, '你好世界HelloWorld', 'utf-8') // each CJK char is 3 bytes
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))

    const policy = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    policy.addRoot(root, 'preview')
    const index = new LocalFileIndex(policy)

    const full = index.readFilePreview(textPath)
    expect(full).toMatchObject({
      name: 'hello.txt',
      content: 'line 1\nline 2\n',
      truncated: false,
      encoding: 'utf-8',
    })

    // 7 bytes splits the 3rd Chinese char (bytes 6..8); decoder should trim cleanly to first 2 chars
    const truncated = index.readFilePreview(utf8Path, 7)
    expect(truncated.truncated).toBe(true)
    expect(truncated.content).toBe('你好')
    expect(truncated.content.includes('\uFFFD')).toBe(false)

    expect(() => index.readFilePreview(binPath)).toThrow(/Binary files cannot be previewed/)
    expect(() => index.readFilePreview(root)).toThrow(/not a file/)
  })

  it('exports helper utilities isBinaryBuffer and fuzzyMatchScore', () => {
    expect(isBinaryBuffer(Buffer.from('plain text\n\t\r'))).toBe(false)
    expect(isBinaryBuffer(Buffer.from([0x41, 0x00, 0x42]))).toBe(true)
    expect(fuzzyMatchScore('app.ts', 'app.ts')).toBeGreaterThan(
      fuzzyMatchScore('app.ts', 'src/my-app-helper.ts'),
    )
    expect(fuzzyMatchScore('xyz', 'abc.ts')).toBe(0)
  })
})
