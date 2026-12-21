import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsRunner } from '../electron/bridge/fsRunner'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import { SkillCacheManager } from '../electron/bridge/skillCacheManager'

const tempDirs: string[] = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-skill-cache-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('SkillCacheManager', () => {
  it('caches synced skill files, hits on matching content_hash, and replaces on hash change', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({
      homeDir: tmp,
      managedReadOnlyRoots: [cacheRoot],
    })
    const manager = new SkillCacheManager(cacheRoot, policy)

    const miss = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0',
      content_hash: 'hash-v1',
    })
    expect(miss).toEqual({ cached: false, local_path: null })

    const synced = await manager.handle('sync', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0',
      content_hash: 'hash-v1',
      files: [
        { path: 'SKILL.md', content_b64: Buffer.from('# Designer\n').toString('base64') },
        {
          path: 'references/style.md',
          content_b64: Buffer.from('Use grid layout.').toString('base64'),
        },
        {
          path: 'scripts/run.py',
          content_b64: Buffer.from('print("ok")\n').toString('base64'),
        },
      ],
    })
    const localPath = String(synced.local_path)
    expect(localPath).toContain(path.join('ws-1', 'acme__designer', '1.0.0'))
    expect(fs.readFileSync(path.join(localPath, 'references', 'style.md'), 'utf-8')).toBe(
      'Use grid layout.',
    )

    const hit = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0',
      content_hash: 'hash-v1',
    })
    expect(hit).toEqual({ cached: true, local_path: localPath })

    // Re-sync with updated hash replaces stale files cleanly.
    const hashMiss = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0',
      content_hash: 'hash-v2',
    })
    expect(hashMiss).toEqual({ cached: false, local_path: null })

    await manager.handle('sync', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0',
      content_hash: 'hash-v2',
      files: [{ path: 'SKILL.md', content_b64: Buffer.from('# V2\n').toString('base64') }],
    })
    expect(fs.existsSync(path.join(localPath, 'references', 'style.md'))).toBe(false)
    expect(fs.readFileSync(path.join(localPath, 'SKILL.md'), 'utf-8')).toBe('# V2\n')
  })

  it('allows FsRunner L0 reads inside synced skill cache and denies L1 writes', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({
      homeDir: tmp,
      managedReadOnlyRoots: [cacheRoot],
    })
    const manager = new SkillCacheManager(cacheRoot, policy)
    const fsRunner = new FsRunner(policy)

    const synced = await manager.handle('sync', {
      workspace_id: 'ws-1',
      safe_name: 'writing',
      version: '2.0.0',
      content_hash: 'hash-1',
      files: [
        { path: 'references/doc.md', content_b64: Buffer.from('Read me').toString('base64') },
      ],
    })
    const docPath = path.join(String(synced.local_path), 'references', 'doc.md')

    const readRes = await fsRunner.handle('read_text', { path: docPath })
    expect(readRes.content).toBe('Read me')

    await expect(
      fsRunner.handle('write_bytes', {
        path: docPath,
        content_b64: Buffer.from('tampered').toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' })
  })

  it('rejects path traversal, reserved meta filename, invalid segments, and kill switch', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({
      homeDir: tmp,
      managedReadOnlyRoots: [cacheRoot],
    })
    const manager = new SkillCacheManager(cacheRoot, policy)

    await expect(
      manager.handle('sync', {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
        files: [{ path: '../escape.txt', content_b64: Buffer.from('x').toString('base64') }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    await expect(
      manager.handle('sync', {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
        files: [{ path: '/abs/file.txt', content_b64: Buffer.from('x').toString('base64') }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    await expect(
      manager.handle('sync', {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
        files: [{ path: '.skill-meta.json', content_b64: Buffer.from('{}').toString('base64') }],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    await expect(
      manager.handle('check', {
        workspace_id: '../ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    policy.activateKillSwitch()
    await expect(
      manager.handle('check', {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
      }),
    ).rejects.toMatchObject({ code: 'USER_ABORTED' })
  })
})
