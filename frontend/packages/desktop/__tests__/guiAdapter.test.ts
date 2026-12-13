import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgeRpcError } from '../electron/bridge/fsRunner'
import { GuiAutomationAdapter, type GuiCommandRunner } from '../electron/bridge/guiAdapter'
import { PolicyEngine } from '../electron/bridge/policyEngine'

const tempDirs: string[] = []

function makePolicy(): PolicyEngine {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubeplex-gui-test-'))
  tempDirs.push(dir)
  return new PolicyEngine({ dataDir: dir })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('GuiAutomationAdapter', () => {
  it('blocks calls when disabled or when kill switch is active', async () => {
    const policy = makePolicy()
    const runCommand = vi.fn<GuiCommandRunner>()
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: false,
      runCommand,
    })

    await expect(adapter.handle('req-1', 'list_windows', {})).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })

    adapter.setEnabled(true)
    policy.activateKillSwitch()
    await expect(adapter.handle('req-2', 'list_windows', {})).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('rejects CLI flag injection in app/ref/key parameters', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('full_auto')
    const runCommand = vi.fn<GuiCommandRunner>()
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
    })

    await expect(adapter.handle('req-1', 'snapshot', { app: '--headed' })).rejects.toBeInstanceOf(
      BridgeRpcError,
    )
    await expect(adapter.handle('req-2', 'click', { ref: '-x' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    })
    await expect(adapter.handle('req-3', 'press_key', { key: '--evil' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('runs background snapshot and click by default, passing --headed only when requested', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('full_auto')
    const runCommand = vi.fn<GuiCommandRunner>(async (_bin, args) => {
      if (args[0] === 'snapshot') {
        return { stdout: '[Window] @e1 Button("Save")', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'screenshot') {
        return {
          stdout: JSON.stringify({
            version: '1',
            ok: true,
            command: 'screenshot',
            data: {
              data: 'iVBORw0KGgo=',
              logical_width: 1440,
              logical_height: 900,
              scale_factor: 2,
              app: 'Finder',
              window_id: 'w1',
            },
          }),
          stderr: '',
          exitCode: 0,
        }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
    })

    const snap = await adapter.handle('req-1', 'snapshot', {
      app: 'Finder',
      window_id: 'w1',
      max_depth: 4,
    })
    expect(snap).toEqual({ snapshot: '[Window] @e1 Button("Save")' })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['snapshot', '--app', 'Finder', '--window-id', 'w1', '--max-depth', '4'],
      expect.any(Object),
    )

    const shot = await adapter.handle('req-2', 'screenshot', { app: 'Finder', window_id: 'w1' })
    expect(shot).toEqual({
      image_b64: 'iVBORw0KGgo=',
      mime_type: 'image/png',
      logical_width: 1440,
      logical_height: 900,
      scale_factor: 2,
      app: 'Finder',
      window_id: 'w1',
    })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['screenshot', '--app', 'Finder', '--window-id', 'w1'],
      expect.any(Object),
    )

    await adapter.handle('req-3', 'click', { ref: '@e1', app: 'Finder' })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['click', '@e1'],
      expect.any(Object),
    )

    await adapter.handle('req-4', 'click', { x: 100, y: 200, headed: true })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['mouse-click', '--xy', '100,200', '--headed'],
      expect.any(Object),
    )

    await adapter.handle('req-5', 'press_key', { key: 'cmd+s', app: 'Finder' })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['press', 'cmd+s', '--app', 'Finder'],
      expect.any(Object),
    )

    await adapter.handle('req-6', 'focus_window', { app: 'Finder', window_id: 'w1' })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['focus-window', '--app', 'Finder', '--window-id', 'w1', '--headed'],
      expect.any(Object),
    )
  })

  it('requires L1 approval in ask mode and aborts if cancelled while awaiting approval', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('ask')
    const runCommand = vi.fn<GuiCommandRunner>(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }))

    let resolveApproval!: (approved: boolean) => void
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
      requestApproval: () =>
        new Promise<boolean>((resolve) => {
          resolveApproval = resolve
        }),
    })

    const promise = adapter.handle('req-cancel', 'type', { text: 'hello', ref: '@e2' })
    adapter.cancel('req-cancel')
    resolveApproval(true)

    await expect(promise).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('aborts pre-kill-switch pending approval even if kill switch is resumed before user clicks approve', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('ask')
    const runCommand = vi.fn<GuiCommandRunner>(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }))
    let capturedSummary = ''
    let resolveApproval!: (approved: boolean) => void
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
      requestApproval: (req) => {
        capturedSummary = req.summary
        return new Promise<boolean>((resolve) => {
          resolveApproval = resolve
        })
      },
    })

    const promise = adapter.handle('req-epoch', 'type', { text: 'secret\nline', ref: '@e2' })
    expect(capturedSummary).toContain('secret line')

    // Simulate kill switch activated + resumed while dialog stayed open.
    policy.activateKillSwitch()
    adapter.killAll()
    policy.resetKillSwitch()
    resolveApproval(true)

    await expect(promise).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('parses agent-desktop --json envelope in list_windows and enforces OS permission checks', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('full_auto')
    let perms: {
      accessibility: 'granted' | 'denied' | 'unknown'
      screenRecording: 'granted' | 'denied' | 'unknown'
    } = {
      accessibility: 'denied',
      screenRecording: 'denied',
    }
    const runCommand = vi.fn<GuiCommandRunner>(async () => ({
      stdout: JSON.stringify({ version: '1', ok: true, data: [{ app: 'Finder', id: 'w1' }] }),
      stderr: '',
      exitCode: 0,
    }))
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      checkPermissions: () => perms,
      runCommand,
    })

    await expect(adapter.handle('req-p1', 'snapshot', {})).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(adapter.handle('req-p2', 'screenshot', {})).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(runCommand).not.toHaveBeenCalled()

    perms = { accessibility: 'granted', screenRecording: 'granted' }
    const res = await adapter.handle('req-lw', 'list_windows', {})
    expect(res).toEqual({ windows: [{ app: 'Finder', id: 'w1' }] })
  })

  it('requires ref for type/scroll, forwards --headed on unscoped press, and parses JSON error envelopes', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('full_auto')
    const runCommand = vi.fn<GuiCommandRunner>(async (_bin, args) => {
      if (args[0] === 'click') {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'STALE_REF',
              message: 'Element ref @e9 is stale',
              suggestion: 'Run snapshot again',
            },
          }),
          stderr: '',
          exitCode: 1,
        }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
    })

    await expect(adapter.handle('req-t0', 'type', { text: 'hello' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    })
    await expect(adapter.handle('req-s0', 'scroll', { direction: 'down' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    })

    await adapter.handle('req-p', 'press_key', { key: 'Return' })
    expect(runCommand).toHaveBeenLastCalledWith(
      '/usr/local/bin/agent-desktop',
      ['press', 'Return', '--headed'],
      expect.any(Object),
    )

    await expect(adapter.handle('req-err', 'click', { ref: '@e9' })).rejects.toMatchObject({
      code: 'STALE_REF',
      message: 'Element ref @e9 is stale (Run snapshot again)',
    })
  })

  it('requires L2 approval for click/type/press_key/focus_window even in trust_session mode and omits app from click summary', async () => {
    const policy = makePolicy()
    policy.setApprovalMode('trust_session')
    const seen: Array<{ riskLevel: string; summary: string }> = []
    const runCommand = vi.fn<GuiCommandRunner>(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }))
    const adapter = new GuiAutomationAdapter(policy, {
      binaryPath: '/usr/local/bin/agent-desktop',
      enabled: true,
      runCommand,
      requestApproval: async (req) => {
        seen.push({ riskLevel: req.riskLevel, summary: req.summary })
        return false
      },
    })

    await expect(
      adapter.handle('req-click', 'click', { x: 10, y: 20, app: 'FakeApp' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(seen[0]?.riskLevel).toBe('L2')
    expect(seen[0]?.summary).not.toContain('FakeApp')

    await expect(
      adapter.handle('req-type', 'type', { ref: '@e1', text: 'rm -rf' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(seen[1]?.riskLevel).toBe('L2')

    await expect(adapter.handle('req-key', 'press_key', { key: 'Return' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(seen[2]?.riskLevel).toBe('L2')

    await expect(
      adapter.handle('req-focus', 'focus_window', { app: 'Terminal' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(seen[3]?.riskLevel).toBe('L2')
    expect(runCommand).not.toHaveBeenCalled()
  })
})
