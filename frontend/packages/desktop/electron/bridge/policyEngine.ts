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

export type PolicyAllowRuleKind = 'shell_prefix' | 'fs_path' | 'browser_domain'

export interface PolicyAllowRule {
  id: string
  kind: PolicyAllowRuleKind
  pattern: string
  label?: string
  createdAt: string
}

export interface PolicyAllowRuleInput {
  kind: PolicyAllowRuleKind
  pattern: string
  label?: string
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
const VALID_ALLOW_RULE_KINDS = new Set<PolicyAllowRuleKind>([
  'shell_prefix',
  'fs_path',
  'browser_domain',
])

const UNSAFE_UNQUOTED_SHELL_CHARS = new Set([
  ';',
  '&',
  '|',
  '<',
  '>',
  '`',
  '$',
  '(',
  ')',
  '{',
  '}',
  '\\',
  '*',
  '?',
  '[',
  ']',
  '!',
  '#',
])

const UNSAFE_DOUBLE_QUOTED_SHELL_CHARS = new Set([
  '`',
  '$',
  '\\',
  ';',
  '&',
  '|',
  '<',
  '>',
  '(',
  ')',
])
// PowerShell treats Unicode curly quotes and en/em/horizontal dashes as syntax tokens.
const UNSAFE_UNICODE_SHELL_CHARS_RE = /[\u2018-\u201f\u2013-\u2015]/

const BLOCKED_SHELL_SUGGESTION_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ash',
  'ksh',
  'csh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'sudo',
  'su',
  'doas',
  'eval',
  'exec',
  'env',
  'xargs',
  'rm',
  'rmdir',
  'dd',
  'mkfs',
  'chmod',
  'chown',
  'kill',
  'killall',
  'pkill',
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'python',
  'python3',
  'node',
  'deno',
  'bun',
  'ruby',
  'perl',
  'php',
  'awk',
  'sed',
  'find',
])

const BLOCKED_GIT_SUGGESTION_SUBCOMMANDS = new Set([
  'push',
  'reset',
  'clean',
  'rebase',
  'rm',
  'filter-branch',
  'gc',
  'prune',
  'config',
  'remote',
  'submodule',
])

const SUBCOMMAND_SUGGESTION_CLIS = new Set([
  'pnpm',
  'yarn',
  'cargo',
  'go',
  'make',
  'ruff',
  'alembic',
])

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]+$/
const BROWSER_DOMAIN_RE = /^(\*\.)?(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)$/

/**
 * Parse a simple shell command into argv tokens, rejecting any shell
 * metacharacters, command substitutions, redirections, pipelines, chaining,
 * newlines, or unclosed quotes so allowlist prefixes cannot be bypassed.
 */
export function tokenizeSafeShellCommand(command: string): string[] | null {
  if (typeof command !== 'string') return null
  if (
    command.includes('\0') ||
    command.includes('\n') ||
    command.includes('\r') ||
    UNSAFE_UNICODE_SHELL_CHARS_RE.test(command)
  ) {
    return null
  }
  const trimmed = command.trim()
  if (!trimmed) return null

  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (UNSAFE_DOUBLE_QUOTED_SHELL_CHARS.has(ch)) {
        return null
      } else {
        current += ch
      }
      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (UNSAFE_UNQUOTED_SHELL_CHARS.has(ch)) {
      return null
    }
    if (ch === '~' && !hasToken) {
      return null
    }
    current += ch
    hasToken = true
  }

  if (quote !== null) return null
  if (hasToken) tokens.push(current)
  return tokens.length > 0 ? tokens : null
}

/**
 * Derive a concise, safe shell_prefix suggestion for an approval prompt,
 * returning null for compound, metacharacter, or destructive commands.
 */
export function suggestSafeShellPrefix(command: string): string | null {
  const tokens = tokenizeSafeShellCommand(command)
  if (!tokens || tokens.length === 0) return null

  const first = tokens[0]
  if (!first || first.includes('=') || first.includes('/') || first.includes('\\')) {
    return null
  }
  if (!SAFE_TOKEN_RE.test(first)) return null

  const cmd0 = first.toLowerCase()
  if (BLOCKED_SHELL_SUGGESTION_BINARIES.has(cmd0)) return null

  if (cmd0 === 'uv' && tokens[1] === 'run' && tokens[2] && !tokens[2].startsWith('-')) {
    const sub = tokens[2]
    if (!SAFE_TOKEN_RE.test(sub) || BLOCKED_SHELL_SUGGESTION_BINARIES.has(sub.toLowerCase())) {
      return null
    }
    return `uv run ${sub}`
  }

  if (cmd0 === 'npm' && tokens[1] === 'run' && tokens[2] && !tokens[2].startsWith('-')) {
    return SAFE_TOKEN_RE.test(tokens[2]) ? `npm run ${tokens[2]}` : null
  }

  if (
    (cmd0 === 'pnpm' || cmd0 === 'yarn') &&
    tokens[1] === '--filter' &&
    tokens[2] &&
    tokens[3] &&
    !tokens[3].startsWith('-')
  ) {
    if (/^[A-Za-z0-9@/_.-]+$/.test(tokens[2]) && SAFE_TOKEN_RE.test(tokens[3])) {
      return `${first} --filter ${tokens[2]} ${tokens[3]}`
    }
    return null
  }

  if (cmd0 === 'git') {
    const sub = tokens[1]
    if (
      !sub ||
      sub.startsWith('-') ||
      !SAFE_TOKEN_RE.test(sub) ||
      BLOCKED_GIT_SUGGESTION_SUBCOMMANDS.has(sub.toLowerCase())
    ) {
      return null
    }
    return `git ${sub}`
  }

  if (SUBCOMMAND_SUGGESTION_CLIS.has(cmd0)) {
    const sub = tokens[1]
    if (sub && !sub.startsWith('-') && SAFE_TOKEN_RE.test(sub)) {
      return `${first} ${sub}`
    }
    return first
  }

  return first
}

function hasGlobChars(pattern: string): boolean {
  return /[*?]/.test(pattern)
}

function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  const normalized = glob.replace(/\\/g, '/')
  let regexStr = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?'
          i += 2
        } else {
          regexStr += '.*'
          i += 1
        }
      } else {
        regexStr += '[^/]*'
      }
    } else if (ch === '?') {
      regexStr += '[^/]'
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regexStr += '$'
  return new RegExp(regexStr, caseInsensitive ? 'i' : '')
}

function canonicalizeAbsoluteGlob(pattern: string): string {
  const normalized = pattern.replace(/\\/g, '/')
  const firstGlobIdx = normalized.search(/[*?]/)
  if (firstGlobIdx === -1) {
    return resolveCanonicalPath(pattern).replace(/\\/g, '/')
  }
  const lastSlash = normalized.lastIndexOf('/', firstGlobIdx)
  if (lastSlash <= 0) return normalized
  const staticPrefix = normalized.slice(0, lastSlash)
  const globSuffix = normalized.slice(lastSlash + 1)
  try {
    const resolvedPrefix = resolveCanonicalPath(staticPrefix).replace(/\\/g, '/')
    return `${resolvedPrefix.replace(/\/$/, '')}/${globSuffix}`
  } catch {
    return normalized
  }
}

function normalizeBrowserDomainPattern(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!cleaned || !BROWSER_DOMAIN_RE.test(cleaned)) {
    throw new Error(`Invalid browser domain pattern: ${raw}`)
  }
  return cleaned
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
  private readonly rulesFilePath: string | null
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private roots: AuthorizedRootRecord[] = []
  private allowRules: PolicyAllowRule[] = []
  private readonly managedReadOnlyRoots = new Set<string>()
  private readonly scopedManagedReadOnlyRoots = new Map<string, Map<string, string>>()
  private approvalMode: ApprovalMode = 'ask'
  private aborted = false

  constructor(opts?: {
    dataDir?: string
    platform?: NodeJS.Platform
    homeDir?: string
    initialRoots?: AuthorizedRootRecord[]
    initialAllowRules?: PolicyAllowRule[]
    managedReadOnlyRoots?: string[]
  }) {
    this.filePath = opts?.dataDir ? path.join(opts.dataDir, 'authorized-roots.json') : null
    this.rulesFilePath = opts?.dataDir ? path.join(opts.dataDir, 'policy-rules.json') : null
    this.platform = opts?.platform ?? process.platform
    this.homeDir = opts?.homeDir ?? os.homedir()
    this.roots = opts?.initialRoots ? [...opts.initialRoots] : this.loadRoots()
    this.allowRules = opts?.initialAllowRules ? [...opts.initialAllowRules] : this.loadAllowRules()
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

  private loadAllowRules(): PolicyAllowRule[] {
    if (!this.rulesFilePath) return []
    try {
      const raw = fs.readFileSync(this.rulesFilePath, 'utf-8')
      const parsed = JSON.parse(raw) as PolicyAllowRule[]
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (r) =>
            typeof r?.id === 'string' &&
            VALID_ALLOW_RULE_KINDS.has(r?.kind) &&
            typeof r?.pattern === 'string' &&
            r.pattern.trim().length > 0 &&
            typeof r?.createdAt === 'string',
        )
      }
    } catch {
      // First run or missing file.
    }
    return []
  }

  private saveAllowRules(): void {
    if (!this.rulesFilePath) return
    fs.mkdirSync(path.dirname(this.rulesFilePath), { recursive: true })
    fs.writeFileSync(this.rulesFilePath, JSON.stringify(this.allowRules, null, 2), { mode: 0o600 })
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

  listAllowRules(): PolicyAllowRule[] {
    return this.allowRules.map((r) => ({ ...r }))
  }

  addAllowRule(input: PolicyAllowRuleInput): PolicyAllowRule {
    if (!input || !VALID_ALLOW_RULE_KINDS.has(input.kind)) {
      throw new Error(`Invalid allow rule kind: ${String(input?.kind)}`)
    }
    if (typeof input.pattern !== 'string' || input.pattern.trim().length === 0) {
      throw new Error('Allow rule pattern must not be empty')
    }

    let normalizedPattern: string
    if (input.kind === 'shell_prefix') {
      const tokens = tokenizeSafeShellCommand(input.pattern)
      if (!tokens || tokens.length === 0) {
        throw new Error('Shell allow rule contains disallowed metacharacters or invalid syntax')
      }
      normalizedPattern = tokens.join(' ')
    } else if (input.kind === 'browser_domain') {
      normalizedPattern = normalizeBrowserDomainPattern(input.pattern)
    } else {
      const rawPattern = input.pattern.trim()
      if (
        rawPattern.includes('\0') ||
        /^[\\/]{2}/.test(rawPattern) ||
        (this.platform === 'win32' && isUnsafeWindowsPath(rawPattern))
      ) {
        throw new Error('Invalid filesystem allow rule pattern')
      }
      if (!hasGlobChars(rawPattern) && path.isAbsolute(rawPattern)) {
        const canonical = resolveCanonicalPath(rawPattern)
        if (this.isSensitivePath(canonical)) {
          throw new Error(`Sensitive path cannot be allowlisted: ${canonical}`)
        }
        normalizedPattern = canonical
      } else {
        normalizedPattern = rawPattern
      }
    }

    const label = input.label?.trim() || undefined
    const existing = this.allowRules.find(
      (r) => r.kind === input.kind && r.pattern === normalizedPattern,
    )
    if (existing) {
      if (label && existing.label !== label) {
        existing.label = label
        this.saveAllowRules()
      }
      return { ...existing }
    }

    const rec: PolicyAllowRule = {
      id: `rule-${crypto.randomBytes(6).toString('hex')}`,
      kind: input.kind,
      pattern: normalizedPattern,
      ...(label ? { label } : {}),
      createdAt: new Date().toISOString(),
    }
    this.allowRules.push(rec)
    this.saveAllowRules()
    return { ...rec }
  }

  removeAllowRule(ruleId: string): void {
    const next = this.allowRules.filter((r) => r.id !== ruleId)
    if (next.length !== this.allowRules.length) {
      this.allowRules = next
      this.saveAllowRules()
    }
  }

  matchesShellAllowRule(command: string): boolean {
    if (this.aborted) return false
    const cmdTokens = tokenizeSafeShellCommand(command)
    if (!cmdTokens || cmdTokens.length === 0) return false

    for (const rule of this.allowRules) {
      if (rule.kind !== 'shell_prefix') continue
      const ruleTokens = tokenizeSafeShellCommand(rule.pattern)
      if (!ruleTokens || ruleTokens.length === 0) continue
      if (cmdTokens.length < ruleTokens.length) continue
      let matched = true
      for (let i = 0; i < ruleTokens.length; i += 1) {
        if (cmdTokens[i] !== ruleTokens[i]) {
          matched = false
          break
        }
      }
      if (matched) return true
    }
    return false
  }

  private getContainingAuthorizedRoots(canonicalPath: string): string[] {
    const matched: string[] = []
    for (const root of this.roots) {
      try {
        const resolvedRoot = resolveCanonicalPath(root.path)
        if (isContainedIn(canonicalPath, resolvedRoot, this.platform)) {
          matched.push(resolvedRoot)
        }
      } catch {
        // Ignore unresolvable roots.
      }
    }
    return matched
  }

  matchesFsAllowRule(canonicalPath: string): boolean {
    if (this.aborted) return false
    if (
      typeof canonicalPath !== 'string' ||
      !canonicalPath.trim() ||
      canonicalPath.includes('\0')
    ) {
      return false
    }
    let resolved: string
    try {
      resolved = resolveCanonicalPath(canonicalPath)
    } catch {
      return false
    }
    if (this.platform === 'win32' && isUnsafeWindowsPath(resolved)) return false
    if (this.isSensitivePath(resolved)) return false

    const containingRoots = this.getContainingAuthorizedRoots(resolved)
    if (containingRoots.length === 0) return false

    const caseInsensitive = this.platform === 'darwin' || this.platform === 'win32'
    const normalizedResolved = resolved.replace(/\\/g, '/')

    for (const rule of this.allowRules) {
      if (rule.kind !== 'fs_path') continue
      const pat = rule.pattern.trim()
      if (!pat) continue

      if (!hasGlobChars(pat)) {
        if (path.isAbsolute(pat)) {
          try {
            const resolvedRule = resolveCanonicalPath(pat)
            if (isContainedIn(resolved, resolvedRule, this.platform)) return true
          } catch {
            // Skip unresolvable rule path.
          }
        } else {
          for (const rootPath of containingRoots) {
            try {
              const resolvedRule = resolveCanonicalPath(path.resolve(rootPath, pat))
              if (
                isContainedIn(resolvedRule, rootPath, this.platform) &&
                isContainedIn(resolved, resolvedRule, this.platform)
              ) {
                return true
              }
            } catch {
              // Skip unresolvable relative rule path.
            }
          }
        }
        continue
      }

      if (path.isAbsolute(pat)) {
        const canonicalGlob = canonicalizeAbsoluteGlob(pat)
        if (globToRegExp(canonicalGlob, caseInsensitive).test(normalizedResolved)) {
          return true
        }
      } else {
        const re = globToRegExp(pat, caseInsensitive)
        for (const rootPath of containingRoots) {
          const rel = path.relative(rootPath, resolved).replace(/\\/g, '/')
          if (rel && !rel.startsWith('..') && re.test(rel)) {
            return true
          }
        }
      }
    }
    return false
  }

  matchesBrowserAllowRule(url: string): boolean {
    if (this.aborted) return false
    if (typeof url !== 'string' || !url.trim()) return false
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
    if (!hostname) return false

    for (const rule of this.allowRules) {
      if (rule.kind !== 'browser_domain') continue
      const pat = rule.pattern.trim().toLowerCase().replace(/\.$/, '')
      if (!pat) continue
      if (pat.startsWith('*.')) {
        const base = pat.slice(2)
        if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
          return true
        }
      } else if (hostname === pat) {
        return true
      }
    }
    return false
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

    let requiresApproval = this.requiresApprovalForRisk(riskLevel)
    if (requiresApproval && riskLevel === 'L1' && this.matchesFsAllowRule(canonical)) {
      requiresApproval = false
    }

    return {
      allowed: true,
      requiresApproval,
      riskLevel,
      canonicalPath: canonical,
    }
  }

  evaluateShell(cwd: string | undefined, command?: string): PolicyDecision {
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
    const decision = this.evaluatePath(targetCwd, 'L2')
    if (
      decision.allowed &&
      decision.requiresApproval &&
      typeof command === 'string' &&
      this.matchesShellAllowRule(command)
    ) {
      return {
        ...decision,
        requiresApproval: false,
      }
    }
    return decision
  }
}
