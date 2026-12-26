import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'
import { LocalFileIndex } from '../electron/bridge/localFileIndex'
import { PolicyEngine } from '../electron/bridge/policyEngine'
import {
  buildQuickEntryDevUrl,
  captureActiveScreenThumbnail,
  clampQuickEntryHeight,
  computeQuickEntryBounds,
  QUICK_ENTRY_IPC_CHANNELS,
  QUICK_ENTRY_MAX_HEIGHT,
  QUICK_ENTRY_MIN_HEIGHT,
  QUICK_ENTRY_WIDTH,
  QuickEntryWindowController,
  registerQuickEntryAndFilesIpc,
  type QuickEntryWindowLike,
} from '../electron/main/quickEntryWindow'
import type { AuthorizedRoot } from '../electron/shared/types'
import { isQuickEntryLocation } from '../renderer/src/components/QuickEntryApp'
import {
  buildMessageWithContext,
  filterContextCandidates,
  type AuthorizedBrowserTab,
  type AuthorizedFileCandidate,
  type ContextReference,
} from '../renderer/src/lib/contextMentions'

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

function createFakeQuickEntryWindow(initialBounds: Rectangle) {
  let bounds: Rectangle = { ...initialBounds }
  let destroyed = false
  let visible = false
  const winListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const loadURL = vi.fn()
  const loadFile = vi.fn()
  const show = vi.fn(() => {
    visible = true
  })
  const focus = vi.fn()
  const hide = vi.fn(() => {
    visible = false
  })
  const close = vi.fn(() => {
    destroyed = true
    visible = false
    for (const fn of winListeners.get('closed') ?? []) fn()
  })
  const setBounds = vi.fn((next: Rectangle) => {
    bounds = { ...next }
  })
  const setAlwaysOnTop = vi.fn()
  const setVisibleOnAllWorkspaces = vi.fn()
  const send = vi.fn()

  const win: QuickEntryWindowLike = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    getBounds: () => ({ ...bounds }),
    setBounds,
    setAlwaysOnTop,
    setVisibleOnAllWorkspaces,
    loadURL,
    loadFile,
    show,
    focus,
    hide,
    close,
    on(event, listener) {
      const list = winListeners.get(event) ?? []
      list.push(listener)
      winListeners.set(event, list)
      return win
    },
    webContents: {
      on(event, listener) {
        const list = wcListeners.get(event) ?? []
        list.push(listener)
        wcListeners.set(event, list)
        return win.webContents
      },
      send,
      setWindowOpenHandler: vi.fn(),
    },
  }

  return {
    win,
    loadURL,
    loadFile,
    show,
    focus,
    hide,
    close,
    setBounds,
    setAlwaysOnTop,
    send,
    emitWin(event: string, ...args: unknown[]) {
      for (const fn of winListeners.get(event) ?? []) fn(...args)
    },
    emitWc(event: string, ...args: unknown[]) {
      for (const fn of wcListeners.get(event) ?? []) fn(...args)
    },
  }
}

describe('QuickEntryWindowController & helpers', () => {
  it('computes centered top-third bounds and clamps height', () => {
    const workArea: Rectangle = { x: 100, y: 25, width: 1440, height: 900 }
    const bounds = computeQuickEntryBounds(workArea)
    expect(bounds.width).toBe(QUICK_ENTRY_WIDTH)
    expect(bounds.height).toBe(QUICK_ENTRY_MIN_HEIGHT)
    expect(bounds.x).toBe(100 + (1440 - QUICK_ENTRY_WIDTH) / 2)
    expect(bounds.y).toBe(25 + Math.round(900 * 0.24))

    expect(clampQuickEntryHeight(50)).toBe(QUICK_ENTRY_MIN_HEIGHT)
    expect(clampQuickEntryHeight(999)).toBe(QUICK_ENTRY_MAX_HEIGHT)
    expect(clampQuickEntryHeight(210.4)).toBe(210)
    expect(buildQuickEntryDevUrl('http://localhost:5173')).toBe(
      'http://localhost:5173/?mode=quick-entry',
    )
  })

  it('detects quick-entry mode from query param or hash', () => {
    expect(isQuickEntryLocation({ search: '?mode=quick-entry', hash: '' })).toBe(true)
    expect(isQuickEntryLocation({ search: '?foo=1&mode=quick-entry', hash: '' })).toBe(true)
    expect(isQuickEntryLocation({ search: '', hash: '#quick-entry' })).toBe(true)
    expect(isQuickEntryLocation({ search: '', hash: '#quick-entry?tab=1' })).toBe(true)
    expect(isQuickEntryLocation({ search: '', hash: '' })).toBe(false)
    expect(isQuickEntryLocation({ search: '?mode=main', hash: '#home' })).toBe(false)
  })

  it('captures screen thumbnail safely and returns null when permission is denied', async () => {
    const fakeCapturer = {
      getSources: vi.fn(async () => [
        {
          thumbnail: {
            isEmpty: () => false,
            toDataURL: () => 'data:image/png;base64,AAAA',
          },
        },
      ]),
    }

    const granted = await captureActiveScreenThumbnail({
      desktopCapturer: fakeCapturer,
      systemPreferences: { getMediaAccessStatus: () => 'granted' },
      platform: 'darwin',
    })
    expect(granted).toBe('data:image/png;base64,AAAA')

    const denied = await captureActiveScreenThumbnail({
      desktopCapturer: fakeCapturer,
      systemPreferences: { getMediaAccessStatus: () => 'denied' },
      platform: 'darwin',
    })
    expect(denied).toBeNull()

    const failed = await captureActiveScreenThumbnail({
      desktopCapturer: {
        getSources: vi.fn(async () => {
          throw new Error('Screen Recording permission required')
        }),
      },
      platform: 'win32',
    })
    expect(failed).toBeNull()
  })

  it('manages overlay lifecycle: show, blur/Escape hide, resize, submit with screen context, and open main', async () => {
    const workArea: Rectangle = { x: 0, y: 0, width: 1600, height: 1000 }
    let createdOpts: BrowserWindowConstructorOptions | null = null
    const fake = createFakeQuickEntryWindow(computeQuickEntryBounds(workArea))
    const onSubmit = vi.fn()
    const onOpenMainWindow = vi.fn()
    const captureScreen = vi.fn(async () => 'data:image/png;base64,SCREEN')

    const controller = new QuickEntryWindowController({
      devServerUrl: 'http://localhost:5173',
      onSubmit,
      onOpenMainWindow,
      createWindow: (opts) => {
        createdOpts = opts
        return fake.win
      },
      getCursorDisplayWorkArea: () => workArea,
      captureScreen,
    })

    controller.show()
    expect(controller.isVisible()).toBe(true)
    expect(createdOpts).toMatchObject({ frame: false, transparent: true, alwaysOnTop: true })
    expect(fake.loadURL).toHaveBeenCalledWith('http://localhost:5173/?mode=quick-entry')
    expect(fake.show).toHaveBeenCalledTimes(1)
    expect(fake.focus).toHaveBeenCalledTimes(1)

    // Blur hides overlay
    fake.emitWin('blur')
    expect(controller.isVisible()).toBe(false)
    expect(fake.hide).toHaveBeenCalledTimes(1)

    // Toggle shows again, Escape hides
    controller.toggle()
    expect(controller.isVisible()).toBe(true)
    const preventDefault = vi.fn()
    fake.emitWc('before-input-event', { preventDefault }, { key: 'Escape', type: 'keyDown' })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(controller.isVisible()).toBe(false)

    // Resize clamps height
    expect(controller.resizeHeight(240)).toBe(240)
    expect(fake.win.getBounds?.().height).toBe(240)
    expect(controller.resizeHeight(500)).toBe(QUICK_ENTRY_MAX_HEIGHT)

    // Submit with screen context captures thumbnail and invokes callback
    controller.show()
    const res = await controller.submit({
      prompt: '  Summarize this window  ',
      attachScreenContext: true,
    })
    expect(res).toEqual({ ok: true, attachedScreen: true })
    expect(controller.isVisible()).toBe(false)
    expect(captureScreen).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith({
      prompt: 'Summarize this window',
      attachScreenContext: true,
      screenThumbnailDataUrl: 'data:image/png;base64,SCREEN',
    })

    // Empty prompt is ignored
    const emptyRes = await controller.submit({ prompt: '   ', attachScreenContext: false })
    expect(emptyRes).toEqual({ ok: false, attachedScreen: false })

    // Open main window hides overlay and calls callback
    controller.show()
    controller.openMainWindow()
    expect(controller.isVisible()).toBe(false)
    expect(onOpenMainWindow).toHaveBeenCalledTimes(1)

    controller.dispose()
    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it('registers quick-entry and local file IPC handlers cleanly', async () => {
    const root = makeTempDir('cubeplex-ipc-root-')
    fs.writeFileSync(path.join(root, 'index.ts'), 'export const answer = 42\n')

    const policy = new PolicyEngine({ homeDir: makeTempDir('cubeplex-home-') })
    policy.addRoot(root, 'app')
    const localFileIndex = new LocalFileIndex(policy)

    const onSubmit = vi.fn()
    const onOpenMainWindow = vi.fn()
    const fake = createFakeQuickEntryWindow({ x: 0, y: 0, width: 640, height: 120 })
    const quickEntry = new QuickEntryWindowController({
      onSubmit,
      onOpenMainWindow,
      createWindow: () => fake.win,
      captureScreen: async () => null,
    })

    const handlers = new Map<string, (_ev: unknown, ...args: unknown[]) => unknown>()
    const channels = registerQuickEntryAndFilesIpc({
      ipcMain: {
        handle(channel, listener) {
          handlers.set(channel, listener)
        },
      },
      quickEntry,
      localFileIndex,
    })

    expect(channels).toEqual(Object.values(QUICK_ENTRY_IPC_CHANNELS))

    const dirEntries = handlers.get(QUICK_ENTRY_IPC_CHANNELS.filesListDir)?.({}, root) as Array<{
      name: string
    }>
    expect(dirEntries.map((e) => e.name)).toEqual(['index.ts'])

    const matches = handlers.get(QUICK_ENTRY_IPC_CHANNELS.filesSearch)?.({}, 'index', 10) as Array<{
      name: string
    }>
    expect(matches.map((m) => m.name)).toEqual(['index.ts'])

    const preview = handlers.get(QUICK_ENTRY_IPC_CHANNELS.filesReadPreview)?.(
      {},
      path.join(root, 'index.ts'),
      1024,
    ) as { content: string }
    expect(preview.content).toContain('answer = 42')

    const submitResult = await handlers.get(QUICK_ENTRY_IPC_CHANNELS.submit)?.(
      {},
      { prompt: 'Hello', attachScreenContext: false },
    )
    expect(submitResult).toEqual({ ok: true, attachedScreen: false })
    expect(onSubmit).toHaveBeenCalledWith({
      prompt: 'Hello',
      attachScreenContext: false,
      screenThumbnailDataUrl: null,
    })

    handlers.get(QUICK_ENTRY_IPC_CHANNELS.openMain)?.({})
    expect(onOpenMainWindow).toHaveBeenCalledTimes(1)
  })
})

describe('Local @file context mentions', () => {
  const roots: AuthorizedRoot[] = [{ id: 'r1', label: 'cubeplex', path: '/Users/dev/cubeplex' }]
  const tabs: AuthorizedBrowserTab[] = [
    { tabId: 't1', title: 'Docs', url: 'https://docs.example.com', active: true },
  ]
  const files: AuthorizedFileCandidate[] = [
    {
      path: '/Users/dev/cubeplex/src/QuickEntryApp.tsx',
      relativePath: 'src/QuickEntryApp.tsx',
      rootLabel: 'cubeplex',
      name: 'QuickEntryApp.tsx',
    },
    {
      path: '/Users/dev/cubeplex/README.md',
      relativePath: 'README.md',
      rootLabel: 'cubeplex',
      name: 'README.md',
    },
  ]

  it('includes file candidates with relative path detail and filters by query or kind', () => {
    const all = filterContextCandidates(roots, tabs, '', files)
    expect(all.map((i) => `${i.kind}:${i.label}`)).toEqual([
      'folder:cubeplex',
      'file:QuickEntryApp.tsx',
      'file:README.md',
      'browser_tab:Docs',
    ])
    expect(all[1]).toEqual({
      id: 'file:/Users/dev/cubeplex/src/QuickEntryApp.tsx',
      kind: 'file',
      label: 'QuickEntryApp.tsx',
      detail: 'cubeplex/src/QuickEntryApp.tsx',
      value: '/Users/dev/cubeplex/src/QuickEntryApp.tsx',
    })

    expect(filterContextCandidates(roots, tabs, 'quickentry', files).map((i) => i.kind)).toEqual([
      'file',
    ])
    expect(filterContextCandidates(roots, tabs, 'file', files).map((i) => i.label)).toEqual([
      'QuickEntryApp.tsx',
      'README.md',
    ])
  })

  it('formats local file references in buildMessageWithContext', () => {
    const fileRef: ContextReference = {
      id: 'file:/Users/dev/cubeplex/src/QuickEntryApp.tsx',
      kind: 'file',
      label: 'QuickEntryApp.tsx',
      detail: 'cubeplex/src/QuickEntryApp.tsx',
      value: '/Users/dev/cubeplex/src/QuickEntryApp.tsx',
    }
    expect(buildMessageWithContext('Explain this component', [fileRef], [])).toBe(
      [
        'Explain this component',
        '',
        '[Referenced context]',
        '- Local file: QuickEntryApp.tsx (/Users/dev/cubeplex/src/QuickEntryApp.tsx)',
      ].join('\n'),
    )
  })
})
