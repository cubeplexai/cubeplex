import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const EXTENSION_FILES = [
  'manifest.json',
  'background.js',
  'popup.html',
  'popup.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
] as const

export function resolveBundledExtensionSourceDir(opts?: {
  resourcesPath?: string
  moduleDir?: string
}): string | null {
  const resourcesPath =
    opts?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates: string[] = []
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'browser-extension'))
  }
  const baseDir = opts?.moduleDir ?? __dirname
  // Dev / unpacked layout: dist-electron/bridge -> ../../.. -> frontend/packages/browser-extension
  candidates.push(path.resolve(baseDir, '../../../browser-extension'))
  candidates.push(path.resolve(baseDir, '../../../../browser-extension'))

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) {
      return candidate
    }
  }
  return null
}

/**
 * Sync the bundled MV3 browser extension into a stable path under app userData
 * so Chrome's "Load unpacked" path survives CubePlex Desktop auto-updates.
 */
export function syncBundledExtensionDir(
  dataDir: string,
  opts?: { sourceDir?: string | null },
): string | null {
  const sourceDir =
    opts?.sourceDir !== undefined ? opts.sourceDir : resolveBundledExtensionSourceDir()
  if (!sourceDir) return null

  const targetDir = path.join(dataDir, 'browser-extension')
  fs.mkdirSync(targetDir, { recursive: true })

  for (const filename of EXTENSION_FILES) {
    const src = path.join(sourceDir, filename)
    if (!fs.existsSync(src)) continue
    const dst = path.join(targetDir, filename)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }

  return targetDir
}

const MAC_BROWSER_APPS: Array<{ id: 'chrome' | 'arc' | 'edge'; appName: string; url: string }> = [
  { id: 'chrome', appName: 'Google Chrome', url: 'chrome://extensions' },
  { id: 'arc', appName: 'Arc', url: 'arc://extensions' },
  { id: 'edge', appName: 'Microsoft Edge', url: 'edge://extensions' },
]

function findInstalledMacBrowser(preferred?: 'chrome' | 'edge' | 'arc'): {
  appName: string
  url: string
} {
  const ordered = preferred
    ? [
        ...MAC_BROWSER_APPS.filter((b) => b.id === preferred),
        ...MAC_BROWSER_APPS.filter((b) => b.id !== preferred),
      ]
    : MAC_BROWSER_APPS

  for (const entry of ordered) {
    if (fs.existsSync(`/Applications/${entry.appName}.app`)) {
      return { appName: entry.appName, url: entry.url }
    }
  }
  return { appName: 'Google Chrome', url: 'chrome://extensions' }
}

export function openBrowserExtensionsPage(
  browser?: 'chrome' | 'edge' | 'arc',
): Promise<{ ok: boolean; browser: string; url: string }> {
  return new Promise((resolve) => {
    if (process.platform === 'darwin') {
      const target = findInstalledMacBrowser(browser)
      execFile('open', ['-a', target.appName, target.url], (err) => {
        resolve({ ok: !err, browser: target.appName, url: target.url })
      })
      return
    }
    if (process.platform === 'win32') {
      const exe = browser === 'edge' ? 'msedge' : 'chrome'
      const url = browser === 'edge' ? 'edge://extensions' : 'chrome://extensions'
      execFile('cmd.exe', ['/c', 'start', '', exe, url], (err) => {
        resolve({ ok: !err, browser: exe, url })
      })
      return
    }
    resolve({ ok: false, browser: 'chrome', url: 'chrome://extensions' })
  })
}
