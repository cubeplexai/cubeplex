import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
  ['appdata', 'roaming', 'mozilla', 'firefox'],
]

const SENSITIVE_SYSTEM_PREFIXES = ['/etc/shadow', '/etc/sudoers', '/private/etc/shadow']

function normalizeForComparison(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p)
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isContainedIn(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const normChild = normalizeForComparison(child, platform)
  const normParent = normalizeForComparison(parent, platform)
  const rel = path.relative(normParent, normChild)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Resolve symlinks for an existing path OR for the nearest existing ancestor
 * when the target file does not exist yet (e.g. creating a new file).
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath)
  try {
    return fs.realpathSync(abs)
  } catch {
    const trailing: string[] = []
    let cursor = abs
    while (true) {
      const parent = path.dirname(cursor)
      if (parent === cursor) {
        return abs
      }
      trailing.unshift(path.basename(cursor))
      cursor = parent
      try {
        const realParent = fs.realpathSync(cursor)
        return path.join(realParent, ...trailing)
      } catch {
        // Walk up until an existing ancestor is found.
      }
    }
  }
}

export class PolicyEngine {
  private readonly filePath: string | null
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private roots: AuthorizedRootRecord[] = []
  private approvalMode: ApprovalMode = 'ask'
  private aborted = false

  constructor(opts?: {
    dataDir?: string
    platform?: NodeJS.Platform
    homeDir?: string
    initialRoots?: AuthorizedRootRecord[]
  }) {
    this.filePath = opts?.dataDir ? path.join(opts.dataDir, 'authorized-roots.json') : null
    this.platform = opts?.platform ?? process.platform
    this.homeDir = opts?.homeDir ?? os.homedir()
    this.roots = opts?.initialRoots ? [...opts.initialRoots] : this.loadRoots()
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
      rawPath.startsWith('\\\\') ||
      rawPath.startsWith('//')
    ) {
      throw new Error('Invalid root directory path')
    }
    const canonical = fs.realpathSync(path.resolve(rawPath))
    const stat = fs.statSync(canonical)
    if (!stat.isDirectory()) {
      throw new Error('Authorized root must be a directory')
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
        .map((s) => s.toLowerCase())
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

  evaluatePath(rawPath: string, riskLevel: RiskLevel): PolicyDecision {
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
      rawPath.startsWith('\\\\') ||
      rawPath.startsWith('//')
    ) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        denyCode: 'INVALID_PATH',
        reason: 'Invalid path',
      }
    }

    // Resolve relative paths against the first authorized root if available.
    const candidate = path.isAbsolute(rawPath)
      ? rawPath
      : this.roots[0]
        ? path.resolve(this.roots[0].path, rawPath)
        : path.resolve(rawPath)

    const canonical = resolveCanonicalPath(candidate)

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

    const insideAuthorizedRoot = this.roots.some((root) =>
      isContainedIn(canonical, resolveCanonicalPath(root.path), this.platform),
    )
    if (!insideAuthorizedRoot) {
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
