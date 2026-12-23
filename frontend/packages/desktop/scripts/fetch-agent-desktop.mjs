#!/usr/bin/env node
/**
 * Download or stage the `agent-desktop` binary into `resources/bin/` for
 * Electron packaging (`electron-builder.yml` -> `extraResources`).
 *
 * Usage:
 *   node scripts/fetch-agent-desktop.mjs [--platform darwin|win32|linux] [--arch arm64|x64]
 *                                        [--version v0.1.0|latest] [--source /path/to/bin]
 *                                        [--out-dir resources/bin] [--skip-if-missing] [--force]
 *
 * Environment variables:
 *   AGENT_DESKTOP_VERSION  Release tag or "latest" (default: "latest")
 *   AGENT_DESKTOP_REPO     GitHub repo "owner/name" (default: "cubeplex-ai/agent-desktop")
 *   AGENT_DESKTOP_URL      Direct download URL override
 *   AGENT_DESKTOP_BIN      Local binary path override (copied instead of downloaded)
 *   GITHUB_TOKEN           Optional token for GitHub API / release downloads
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(__dirname, '..')
const DEFAULT_OUT_DIR = path.join(DESKTOP_ROOT, 'resources', 'bin')
const DEFAULT_REPO = 'cubeplex-ai/agent-desktop'

export function parseArgs(argv) {
  const args = {
    platform: process.platform,
    arch: process.arch,
    version: process.env.AGENT_DESKTOP_VERSION || 'latest',
    repo: process.env.AGENT_DESKTOP_REPO || DEFAULT_REPO,
    url: process.env.AGENT_DESKTOP_URL || '',
    source: process.env.AGENT_DESKTOP_BIN || '',
    sha256: process.env.AGENT_DESKTOP_SHA256 || '',
    outDir: DEFAULT_OUT_DIR,
    skipIfMissing: false,
    force: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--skip-if-missing') {
      args.skipIfMissing = true
    } else if (token === '--force') {
      args.force = true
    } else if (token === '--platform' && argv[i + 1]) {
      args.platform = argv[++i]
    } else if (token === '--arch' && argv[i + 1]) {
      args.arch = argv[++i]
    } else if (token === '--version' && argv[i + 1]) {
      args.version = argv[++i]
    } else if (token === '--repo' && argv[i + 1]) {
      args.repo = argv[++i]
    } else if (token === '--url' && argv[i + 1]) {
      args.url = argv[++i]
    } else if (token === '--source' && argv[i + 1]) {
      args.source = argv[++i]
    } else if (token === '--sha256' && argv[i + 1]) {
      args.sha256 = argv[++i]
    } else if (token === '--out-dir' && argv[i + 1]) {
      args.outDir = path.resolve(argv[++i])
    }
  }
  return args
}

export function getExecutableName(platform) {
  return platform === 'win32' ? 'agent-desktop.exe' : 'agent-desktop'
}

export function getAssetName(platform, arch) {
  const platformTag = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : 'linux'
  const archTag = arch === 'arm64' ? 'arm64' : 'x64'
  const ext = platform === 'win32' ? '.exe' : ''
  return `agent-desktop-${platformTag}-${archTag}${ext}`
}

export function buildDownloadUrl({ repo, version, platform, arch, url }) {
  if (url) return url
  const asset = getAssetName(platform, arch)
  if (!version || version === 'latest') {
    return `https://github.com/${repo}/releases/latest/download/${asset}`
  }
  const tag = version.startsWith('v') ? version : `v${version}`
  return `https://github.com/${repo}/releases/download/${tag}/${asset}`
}

function makeExecutable(filePath, platform) {
  if (platform !== 'win32') {
    fs.chmodSync(filePath, 0o755)
  }
}

function ensureOutDir(outDir) {
  fs.mkdirSync(outDir, { recursive: true })
}

function isGitHubApiOrWebOrigin(rawUrl) {
  try {
    const { origin } = new URL(rawUrl)
    return origin === 'https://github.com' || origin === 'https://api.github.com'
  } catch {
    return false
  }
}

async function downloadFile(downloadUrl, destPath, expectedSha256 = '') {
  const headers = {
    'User-Agent': 'cubeplex-desktop-packager',
    Accept: 'application/octet-stream',
  }
  if (process.env.GITHUB_TOKEN && isGitHubApiOrWebOrigin(downloadUrl)) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  }

  const res = await fetch(downloadUrl, { headers, redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} from ${downloadUrl}`)
  }

  const arrayBuffer = await res.arrayBuffer()
  const bytes = Buffer.from(arrayBuffer)
  if (bytes.length === 0) {
    throw new Error(`Downloaded empty file from ${downloadUrl}`)
  }

  if (expectedSha256) {
    const actual = crypto.createHash('sha256').update(bytes).digest('hex')
    if (actual.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${downloadUrl}: expected ${expectedSha256}, got ${actual}`,
      )
    }
  }

  const tmpPath = `${destPath}.tmp`
  fs.writeFileSync(tmpPath, bytes)
  fs.renameSync(tmpPath, destPath)
  return bytes.length
}

export async function stageAgentDesktop(rawArgs = parseArgs(process.argv.slice(2))) {
  const exeName = getExecutableName(rawArgs.platform)
  const destPath = path.join(rawArgs.outDir, exeName)
  ensureOutDir(rawArgs.outDir)

  if (!rawArgs.force && fs.existsSync(destPath)) {
    console.log(`[fetch-agent-desktop] Already staged: ${destPath}`)
    return { status: 'existing', destPath }
  }

  if (rawArgs.source) {
    const resolvedSource = path.resolve(rawArgs.source)
    if (!fs.existsSync(resolvedSource)) {
      const msg = `Local source binary not found: ${resolvedSource}`
      if (rawArgs.skipIfMissing) {
        console.warn(`[fetch-agent-desktop] Warning: ${msg} (skipping due to --skip-if-missing)`)
        return { status: 'skipped', destPath, reason: msg }
      }
      throw new Error(msg)
    }
    fs.copyFileSync(resolvedSource, destPath)
    makeExecutable(destPath, rawArgs.platform)
    console.log(`[fetch-agent-desktop] Staged from local source: ${resolvedSource} -> ${destPath}`)
    return { status: 'copied', destPath }
  }

  const downloadUrl = buildDownloadUrl(rawArgs)
  const expectedSha256 = rawArgs.sha256 || process.env.AGENT_DESKTOP_SHA256 || ''
  try {
    const bytes = await downloadFile(downloadUrl, destPath, expectedSha256)
    makeExecutable(destPath, rawArgs.platform)
    console.log(
      `[fetch-agent-desktop] Downloaded ${bytes} bytes (${rawArgs.platform}/${rawArgs.arch}) -> ${destPath}`,
    )
    return { status: 'downloaded', destPath, bytes }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (rawArgs.skipIfMissing) {
      console.warn(
        `[fetch-agent-desktop] Warning: could not fetch agent-desktop (${message}); continuing due to --skip-if-missing.`,
      )
      return { status: 'skipped', destPath, reason: message }
    }
    throw new Error(`Failed to fetch agent-desktop: ${message}`)
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  stageAgentDesktop().catch((err) => {
    console.error(`[fetch-agent-desktop] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
