import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isUnsafeWindowsPath } from './windowsUtils'

export type ApprovalMode = 'ask' | 'trust_session' | 'full_auto'
export type RiskLevel = 'L0' | 'L1' | 'L2'

export type PolicyDenyCode =
  'PATH_OUT_OF_SCOPE' | 'SENSITIVE_PATH_DENIED' | 'KILL_SWITCH_ACTIVE' | 'INVALID_PATH'

export interface AuthorizedRootRecord {
  id: string
  label: string
  path: string
}

export interface PolicyDecision {
  allowed: boolean
  requiresApproval: boolean
  riskLevel: RiskLevel
  denyCode?: PolicyDenyCode
  canonicalPath?: string
  reason?: string
}

const VALID_APPROVAL_MODES = new Set<ApprovalMode>(['ask', 'trust_session', 'full_auto'])

const SENSITIVE_RELATIVE_SEGMENTS: string[][] = [
  ['.ssh'],
  ['.aws'],
  ['.gnupg'],
  ['.kube'],
  ['.docker'],
  ['.netrc'],
  ['.npmrc'],
  ['library', 'keychains'],
  ['library', 'safari'],
  ['library', 'application support', 'google', 'chrome'],
  ['library', 'application support', 'chromium'],
  ['library', 'application support', 'microsoft edge'],
  ['library', 'application support', 'firefox'],
  ['appdata', 'local', 'google', 'chrome', 'user data'],
  ['appdata', 'local', 'microsoft', 'edge', 'user data'],
  ['appdata', 'local', 'microsoft', 'credentials'],
  ['appdata', 'roaming', 'microsoft', 'protect'],
  ['appdata', 'roaming', 'microsoft', 'credentials'],
  ['appdata', 'roaming', 'mozilla', 'firefox'],
  ['ntuser.dat'],
]

const SENSITIVE_SYSTEM_PREFIXES = [
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/private/etc/shadow',
  '/private/etc/sudoers',
  '/private/etc/sudoers.d',
]

const MAX_SYMLINK_HOPS = 40

function normalizeForComparison(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p)
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isContainedIn(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const normChild = normalizeForComparison(child, platform)
  const normParent = normalizeForComparison(parent, platform)
  const rel = path.relative(normParent, normChild)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Resolve symlinks for both existing paths AND dangling symlinks (whose target
 * does not exist yet), so `fs.write_bytes` cannot escape an authorized folder
 * by writing through a dangling symlink.
 */
export function resolveCanonicalPath(targetPath: string, hops = 0): string {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new Error('Too many symbolic link hops')
  }
  const abs = path.resolve(targetPath)
  try {
    return fs.realpathSync(abs)
  } catch {
    // Walk up from `abs` checking lstat at each component so any dangling
    // symlink (leaf or intermediate) is followed via readlinkSync.
    const trailing: string[] = []
    let cursor = abs
    while (true) {
      let lst: fs.Stats | null = null
      try {
        lst = fs.lstatSync(cursor)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          const parent = path.dirname(cursor)
          if (parent === cursor) {
            return abs
          }
          trailing.unshift(path.basename(cursor))
          cursor = parent
          continue
        }
        throw err
      }
      if (lst.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(cursor)
        const linkBase = path.isAbsolute(linkTarget) ? '' : fs.realpathSync(path.dirname(cursor))
        const resolvedLink = path.isAbsolute(linkTarget)
          ? path.resolve(linkTarget)
          : path.resolve(linkBase, linkTarget)
        const next = trailing.length > 0 ? path.join(resolvedLink, ...trailing) : resolvedLink
        return resolveCanonicalPath(next, hops + 1)
      }
      const realExisting = fs.realpathSync(cursor)
      return trailing.length > 0 ? path.join(realExisting, ...trailing) : realExisting
    }
  }
}

export class PolicyEngine {
  private readonly filePath: string | null
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private roots: AuthorizedRootRecord[] = []
  private readonly managedReadOnlyRoots = new Set<string>()
  private readonly scopedManagedReadOnlyRoots = new Map<string, Map<string, string>>()
  private approvalMode: ApprovalMode = 'ask'
  private aborted = false

  constructor(opts?: {
    dataDir?: string
    platform?: NodeJS.Platform
    homeDir?: string
    initialRoots?: AuthorizedRootRecord[]
    managedReadOnlyRoots?: string[]
  }) {
    this.filePath = opts?.dataDir ? path.join(opts.dataDir, 'authorized-roots.json') : null
    this.platform = opts?.platform ?? process.platform
    this.homeDir = opts?.homeDir ?? os.homedir()
    this.roots = opts?.initialRoots ? [...opts.initialRoots] : this.loadRoots()
    for (const p of opts?.managedReadOnlyRoots ?? []) {
      if (typeof p === 'string' && p.trim().length > 0) {
        this.managedReadOnlyRoots.add(p)
      }
    }
  }

  private loadRoots(): AuthorizedRootRecord[] {
    if (!this.filePath) return []
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as AuthorizedRootRecord[]
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (r) =>
            typeof r?.id === 'string' &&
            typeof r?.label === 'string' &&
            typeof r?.path === 'string',
        )
      }
    } catch {
      // First run or missing file.
    }
    return []
  }

  private saveRoots(): void {
    if (!this.filePath) return
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.writeFileSync(this.filePath, JSON.stringify(this.roots, null, 2), { mode: 0o600 })
  }

  getApprovalMode(): ApprovalMode {
    return this.approvalMode
  }

  setApprovalMode(mode: ApprovalMode): void {
    if (!VALID_APPROVAL_MODES.has(mode)) {
      throw new Error(`Invalid approval mode: ${String(mode)}`)
    }
    this.approvalMode = mode
  }

  isKillSwitchActive(): boolean {
    return this.aborted
  }

  activateKillSwitch(): void {
    this.aborted = true
  }

  resetKillSwitch(): void {
    this.aborted = false
  }

  listRoots(): AuthorizedRootRecord[] {
    return this.roots.map((r) => ({ ...r }))
  }

  listRootMetadata(): Array<{ id: string; label: string }> {
    return this.roots.map((r) => ({ id: r.id, label: r.label }))
  }

  addRoot(rawPath: string, label?: string): AuthorizedRootRecord {
    if (
      !rawPath ||
      rawPath.includes('\0') ||
      /^[\\/]{2}/.test(rawPath) ||
      (this.platform === 'win32' && isUnsafeWindowsPath(rawPath))
    ) {
      throw new Error('Invalid root directory path')
    }
    const canonical = fs.realpathSync(path.resolve(rawPath))
    const stat = fs.statSync(canonical)
    if (!stat.isDirectory()) {
      throw new Error('Authorized root must be a directory')
    }
    if (path.dirname(canonical) === canonical) {
      throw new Error('Filesystem root cannot be authorized directly')
    }
    if (this.isSensitivePath(canonical)) {
      throw new Error(`Sensitive directory cannot be authorized: ${canonical}`)
    }
    const existing = this.roots.find(
      (r) =>
        normalizeForComparison(resolveCanonicalPath(r.path), this.platform) ===
        normalizeForComparison(canonical, this.platform),
    )
    if (existing) {
      if (label?.trim()) {
        existing.label = label.trim()
        this.saveRoots()
      }
      return { ...existing }
    }
    const rec: AuthorizedRootRecord = {
      id: `root-${crypto.randomBytes(6).toString('hex')}`,
      label: label?.trim() || path.basename(canonical) || canonical,
      path: canonical,
    }
    this.roots.push(rec)
    this.saveRoots()
    return { ...rec }
  }

  removeRoot(rootId: string): void {
    this.roots = this.roots.filter((r) => r.id !== rootId)
    this.saveRoots()
  }

  addManagedReadOnlyRoot(rawPath: string): void {
    if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
      this.managedReadOnlyRoots.add(rawPath)
    }
  }

  grantManagedReadOnlyRoot(scopeKey: string, slotKey: string, canonicalPath: string): void {
    if (!scopeKey.trim() || !slotKey.trim() || !canonicalPath.trim()) return
    let slots = this.scopedManagedReadOnlyRoots.get(scopeKey)
    if (!slots) {
      slots = new Map()
      this.scopedManagedReadOnlyRoots.set(scopeKey, slots)
    }
    slots.set(slotKey, canonicalPath)
  }

  clearManagedReadOnlyRoots(): void {
    this.managedReadOnlyRoots.clear()
    this.scopedManagedReadOnlyRoots.clear()
  }

  private isSensitivePath(canonicalPath: string): boolean {
    const lower = canonicalPath.replace(/\\/g, '/').toLowerCase()
    for (const prefix of SENSITIVE_SYSTEM_PREFIXES) {
      if (lower === prefix || lower.startsWith(`${prefix}/`)) return true
    }

    const canonicalHome = resolveCanonicalPath(this.homeDir)
    if (isContainedIn(canonicalPath, canonicalHome, this.platform)) {
      const rel = path.relative(
        normalizeForComparison(canonicalHome, this.platform),
        normalizeForComparison(canonicalPath, this.platform),
      )
      const segments = rel
        .split(path.sep)
        .filter(Boolean)
        .map((s) => {
          const lowerSeg = s.toLowerCase()
          return this.platform === 'win32' ? lowerSeg.replace(/[. ]+$/, '') : lowerSeg
        })
      for (const denied of SENSITIVE_RELATIVE_SEGMENTS) {
        if (segments.length >= denied.length && denied.every((seg, idx) => segments[idx] === seg)) {
          return true
        }
      }
    }
    return false
  }

  private requiresApprovalForRisk(riskLevel: RiskLevel): boolean {
    if (riskLevel === 'L0') return false
    if (riskLevel === 'L1') return this.approvalMode === 'ask'
    return this.approvalMode !== 'full_auto'
  }

  evaluatePath(rawPath: string, riskLevel: RiskLevel, scopeKey?: string): PolicyDecision {
    if (this.aborted) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'KILL_SWITCH_ACTIVE',
        reason: 'Kill switch is active; resume before executing local operations',
      }
    }
    if (
      typeof rawPath !== 'string' ||
      rawPath.trim().length === 0 ||
      rawPath.includes('\0') ||
      /^[\\/]{2}/.test(rawPath) ||
      (this.platform === 'win32' && isUnsafeWindowsPath(rawPath))
    ) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'INVALID_PATH',
        reason: 'Invalid path',
      }
    }

    const candidate = path.isAbsolute(rawPath)
      ? rawPath
      : this.roots[0]
        ? path.resolve(this.roots[0].path, rawPath)
        : path.resolve(rawPath)

    let canonical: string
    try {
      canonical = resolveCanonicalPath(candidate)
    } catch {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'INVALID_PATH',
        reason: 'Unable to resolve canonical path',
      }
    }

    if (this.platform === 'win32' && isUnsafeWindowsPath(canonical)) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'INVALID_PATH',
        reason: 'Resolved Windows path is unsafe',
      }
    }

    if (this.isSensitivePath(canonical)) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'SENSITIVE_PATH_DENIED',
        canonicalPath: canonical,
        reason: `Access to sensitive path is unconditionally denied: ${canonical}`,
      }
    }

    const insideAuthorizedRoot = this.roots.some((root) => {
      try {
        return isContainedIn(canonical, resolveCanonicalPath(root.path), this.platform)
      } catch {
        return false
      }
    })
    if (!insideAuthorizedRoot) {
      let insideManagedReadOnly = false
      for (const rootPath of this.managedReadOnlyRoots) {
        try {
          if (isContainedIn(canonical, resolveCanonicalPath(rootPath), this.platform)) {
            insideManagedReadOnly = true
            break
          }
        } catch {
          // Ignore unresolvable managed root entries.
        }
      }
      if (!insideManagedReadOnly && scopeKey) {
        const scopedSlots = this.scopedManagedReadOnlyRoots.get(scopeKey)
        if (scopedSlots) {
          for (const rootPath of scopedSlots.values()) {
            try {
              const resolvedRoot = resolveCanonicalPath(rootPath)
              if (
                normalizeForComparison(resolvedRoot, this.platform) ===
                  normalizeForComparison(rootPath, this.platform) &&
                isContainedIn(canonical, resolvedRoot, this.platform)
              ) {
                insideManagedReadOnly = true
                break
              }
            } catch {
              // Ignore unresolvable managed root entries.
            }
          }
        }
      }
      if (insideManagedReadOnly) {
        if (riskLevel === 'L0') {
          return {
            allowed: true,
            requiresApproval: false,
            riskLevel: 'L0',
            canonicalPath: canonical,
          }
        }
        return {
          allowed: false,
          requiresApproval: false,
          riskLevel,
          denyCode: 'PATH_OUT_OF_SCOPE',
          canonicalPath: canonical,
          reason: `Path is inside read-only managed directory: ${canonical}`,
        }
      }
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'PATH_OUT_OF_SCOPE',
        canonicalPath: canonical,
        reason: `Path is outside authorized folders: ${canonical}`,
      }
    }

    return {
      allowed: true,
      requiresApproval: this.requiresApprovalForRisk(riskLevel),
      riskLevel,
      canonicalPath: canonical,
    }
  }

  evaluateShell(cwd: string | undefined): PolicyDecision {
    if (this.aborted) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel: 'L2',
        denyCode: 'KILL_SWITCH_ACTIVE',
        reason: 'Local bridge kill switch is active',
      }
    }
    const targetCwd = cwd && cwd !== '.' ? cwd : (this.roots[0]?.path ?? '')
    if (!targetCwd) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel: 'L2',
        denyCode: 'PATH_OUT_OF_SCOPE',
        reason: 'No authorized folder configured for shell execution',
      }
    }
    return this.evaluatePath(targetCwd, 'L2')
  }
}
