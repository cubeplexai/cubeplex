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
    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy, {
      getProfileId: () => 'profile-a',
    })

    const miss = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0+build.1',
      content_hash: 'hash-v1',
    })
    expect(miss).toEqual({ cached: false, local_path: null })

    const synced = await manager.handle('sync', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0+build.1',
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
    expect(localPath).toContain(path.join('profile-a', 'ws-1', 'acme__designer', '1.0.0+build.1'))
    expect(fs.readFileSync(path.join(localPath, 'references', 'style.md'), 'utf-8')).toBe(
      'Use grid layout.',
    )

    const hit = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0+build.1',
      content_hash: 'hash-v1',
    })
    expect(hit).toEqual({ cached: true, local_path: localPath })

    // Deleting a tracked file invalidates cache integrity on check.
    fs.unlinkSync(path.join(localPath, 'references', 'style.md'))
    const corrupted = await manager.handle('check', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0+build.1',
      content_hash: 'hash-v1',
    })
    expect(corrupted).toEqual({ cached: false, local_path: null })

    // Re-sync with updated hash replaces stale files cleanly.
    await manager.handle('sync', {
      workspace_id: 'ws-1',
      safe_name: 'acme__designer',
      version: '1.0.0+build.1',
      content_hash: 'hash-v2',
      files: [{ path: 'SKILL.md', content_b64: Buffer.from('# V2\n').toString('base64') }],
    })
    expect(fs.existsSync(path.join(localPath, 'scripts', 'run.py'))).toBe(false)
    expect(fs.readFileSync(path.join(localPath, 'SKILL.md'), 'utf-8')).toBe('# V2\n')
  })

  it('scopes L0 reads to synced skill dir only, blocks parent listing and cross-workspace reads, and denies L1 writes', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy, {
      getProfileId: () => 'profile-a',
    })
    const fsRunner = new FsRunner(policy)

    // Pre-existing skill cached for another workspace must stay inaccessible.
    const otherWsFile = path.join(cacheRoot, 'profile-a', 'ws-other', 'secret', '1.0.0', 'SKILL.md')
    fs.mkdirSync(path.dirname(otherWsFile), { recursive: true })
    fs.writeFileSync(otherWsFile, 'other workspace secret')

    const synced = await manager.handle(
      'sync',
      {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '2.0.0',
        content_hash: 'hash-1',
        files: [
          { path: 'references/doc.md', content_b64: Buffer.from('Read me').toString('base64') },
        ],
      },
      'conv-1',
    )
    const docPath = path.join(String(synced.local_path), 'references', 'doc.md')

    // Conversation that synced the skill can L0-read it.
    const readRes = await fsRunner.handle('read_text', { path: docPath }, 'req-1', 'conv-1')
    expect(readRes.content).toBe('Read me')

    // A different conversation (e.g. another workspace on the same device) cannot read it.
    await expect(
      fsRunner.handle('read_text', { path: docPath }, 'req-2', 'conv-2'),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' })

    // Upgrading to a newer version revokes the previous version's grant in conv-1.
    const syncedV3 = await manager.handle(
      'sync',
      {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '3.0.0',
        content_hash: 'hash-3',
        files: [
          { path: 'references/doc.md', content_b64: Buffer.from('V3 doc').toString('base64') },
        ],
      },
      'conv-1',
    )
    const v3DocPath = path.join(String(syncedV3.local_path), 'references', 'doc.md')
    expect(
      (await fsRunner.handle('read_text', { path: v3DocPath }, 'req-3', 'conv-1')).content,
    ).toBe('V3 doc')
    await expect(
      fsRunner.handle('read_text', { path: docPath }, 'req-4', 'conv-1'),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' })

    // Listing cacheRoot or reading another workspace's cached skill is denied.
    await expect(
      fsRunner.handle('list_dir', { path: cacheRoot }, 'req-5', 'conv-1'),
    ).rejects.toMatchObject({
      code: 'PATH_OUT_OF_SCOPE',
    })
    await expect(
      fsRunner.handle('read_text', { path: otherWsFile }, 'req-6', 'conv-1'),
    ).rejects.toMatchObject({
      code: 'PATH_OUT_OF_SCOPE',
    })

    // Writes inside synced skill cache are denied.
    await expect(
      fsRunner.handle(
        'write_bytes',
        {
          path: v3DocPath,
          content_b64: Buffer.from('tampered').toString('base64'),
        },
        'req-7',
        'conv-1',
      ),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' })
  })

  it('invalidates cached entry when intermediate symlink escapes targetDir and cancels in-flight sessions on killAll', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const outsideDir = path.join(tmp, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'doc.md'), 'outside')

    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy)

    const synced = await manager.handle(
      'sync',
      {
        workspace_id: 'ws-1',
        safe_name: 'symlink-check',
        version: '1.0.0',
        content_hash: 'h1',
        files: [{ path: 'refs/doc.md', content_b64: Buffer.from('inside').toString('base64') }],
      },
      'conv-1',
    )
    const localPath = String(synced.local_path)
    // Replace intermediate dir `refs` with symlink pointing outside targetDir.
    fs.rmSync(path.join(localPath, 'refs'), { recursive: true, force: true })
    fs.symlinkSync(outsideDir, path.join(localPath, 'refs'))

    const checkAfterTamper = await manager.handle(
      'check',
      {
        workspace_id: 'ws-1',
        safe_name: 'symlink-check',
        version: '1.0.0',
        content_hash: 'h1',
      },
      'conv-1',
    )
    expect(checkAfterTamper).toEqual({ cached: false, local_path: null })

    // killAll invalidates active chunked sessions and bumps epoch.
    const begin = await manager.handle(
      'sync_begin',
      {
        workspace_id: 'ws-1',
        safe_name: 'ephemeral',
        version: '1.0.0',
        content_hash: 'h2',
      },
      'conv-1',
    )
    manager.killAll()
    await expect(
      manager.handle(
        'sync_chunk',
        {
          sync_id: begin.sync_id,
          path: 'SKILL.md',
          content_b64: Buffer.from('hi').toString('base64'),
          append: false,
        },
        'conv-1',
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  })

  it('serializes concurrent syncs for the same skill without clobbering targetDir', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy)

    const payload = {
      workspace_id: 'ws-1',
      safe_name: 'parallel',
      version: '1.0.0',
      content_hash: 'hash-same',
      files: [{ path: 'SKILL.md', content_b64: Buffer.from('# Concurrent\n').toString('base64') }],
    }
    const results = await Promise.all([
      manager.handle('sync', payload, 'conv-1'),
      manager.handle('sync', payload, 'conv-1'),
      manager.handle('sync', payload, 'conv-1'),
      manager.handle(
        'check',
        {
          workspace_id: 'ws-1',
          safe_name: 'parallel',
          version: '1.0.0',
          content_hash: 'hash-same',
        },
        'conv-1',
      ),
    ])

    const expectedPath = String(results[0].local_path)
    for (const res of results.slice(0, 3)) {
      expect(res.local_path).toBe(expectedPath)
    }
    expect(results[3]).toEqual({ cached: true, local_path: expectedPath })
    expect(fs.readFileSync(path.join(expectedPath, 'SKILL.md'), 'utf-8')).toBe('# Concurrent\n')
  })

  it('supports chunked sync_begin / sync_chunk / sync_commit and sync_abort cleanup', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy)

    const begin = await manager.handle('sync_begin', {
      workspace_id: 'ws-1',
      safe_name: 'big-skill',
      version: '1.0.0',
      content_hash: 'hash-big',
    })
    const syncId = String(begin.sync_id)
    await manager.handle('sync_chunk', {
      sync_id: syncId,
      path: 'data/part.txt',
      content_b64: Buffer.from('hello ').toString('base64'),
      append: false,
    })
    await manager.handle('sync_chunk', {
      sync_id: syncId,
      path: 'data/part.txt',
      content_b64: Buffer.from('world').toString('base64'),
      append: true,
    })
    const committed = await manager.handle('sync_commit', { sync_id: syncId })
    const localPath = String(committed.local_path)
    expect(fs.readFileSync(path.join(localPath, 'data', 'part.txt'), 'utf-8')).toBe('hello world')

    // Abort cleans up staged session cleanly.
    const begin2 = await manager.handle('sync_begin', {
      workspace_id: 'ws-1',
      safe_name: 'aborted-skill',
      version: '1.0.0',
      content_hash: 'hash-abort',
    })
    await manager.handle('sync_abort', { sync_id: begin2.sync_id })
    await expect(manager.handle('sync_commit', { sync_id: begin2.sync_id })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    })
  })

  it('rejects empty bundles, path traversal, case-insensitive meta collision, Windows unsafe paths, symlink escapes, and kill switch', async () => {
    const tmp = makeTmpDir()
    const cacheRoot = path.join(tmp, 'skills-cache')
    const outsideDir = path.join(tmp, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    const policy = new PolicyEngine({ homeDir: tmp })
    const manager = new SkillCacheManager(cacheRoot, policy)

    // Empty files array rejected.
    await expect(
      manager.handle('sync', {
        workspace_id: 'ws-1',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
        files: [],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    // Traversal, absolute path, case-insensitive meta filename, Windows reserved name, ADS.
    for (const badPath of [
      '../escape.txt',
      '/abs/file.txt',
      '.SKILL-META.JSON',
      'scripts/CON.txt',
      'file.txt:stream',
      'dir./file.txt',
    ]) {
      await expect(
        manager.handle('sync', {
          workspace_id: 'ws-1',
          safe_name: 'writing',
          version: '1.0.0',
          content_hash: 'h1',
          files: [{ path: badPath, content_b64: Buffer.from('x').toString('base64') }],
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }

    // Invalid segment (traversal or Windows reserved name).
    for (const badWs of ['../ws-1', 'CON', 'ws.']) {
      await expect(
        manager.handle('check', {
          workspace_id: badWs,
          safe_name: 'writing',
          version: '1.0.0',
          content_hash: 'h1',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }

    // Symlinked ancestor inside cacheRoot escaping outside cacheRoot is rejected.
    const profileDir = path.join(cacheRoot, 'default')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.symlinkSync(outsideDir, path.join(profileDir, 'ws-sym'))
    await expect(
      manager.handle('sync', {
        workspace_id: 'ws-sym',
        safe_name: 'writing',
        version: '1.0.0',
        content_hash: 'h1',
        files: [{ path: 'SKILL.md', content_b64: Buffer.from('x').toString('base64') }],
      }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' })

    // Kill switch aborts check and sync.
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
