export type DesktopPreviewKind =
  'image' | 'pdf' | 'video' | 'audio' | 'office' | 'html' | 'markdown' | 'csv' | 'code' | 'other'

const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx'])
const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.bmp',
  '.ico',
  '.tiff',
  '.avif',
])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.ogv', '.m4v'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wma'])
const CODE_EXTS = new Set([
  '.py',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.cfg',
  '.ini',
  '.sh',
  '.bash',
  '.zsh',
  '.css',
  '.scss',
  '.less',
  '.sql',
  '.rs',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.rb',
  '.php',
  '.swift',
  '.kt',
  '.cs',
  '.r',
  '.lua',
  '.pl',
  '.ex',
  '.exs',
  '.vue',
  '.svelte',
  '.xml',
  '.txt',
  '.log',
  '.env',
  '.gitignore',
  '.dockerfile',
  '.makefile',
])

export function getFileExtension(name: string): string {
  const clean = name.split('?')[0].split('#')[0]
  const dot = clean.lastIndexOf('.')
  return dot >= 0 ? clean.slice(dot).toLowerCase() : ''
}

export function classifyFileByNameAndMime(
  filename: string,
  mimeType?: string | null,
): DesktopPreviewKind {
  const ext = getFileExtension(filename)
  const mime = (mimeType ?? '').toLowerCase().split(';')[0].trim()

  if (OFFICE_EXTS.has(ext)) return 'office'
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf'
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image'
  if (VIDEO_EXTS.has(ext) || mime.startsWith('video/')) return 'video'
  if (AUDIO_EXTS.has(ext) || mime.startsWith('audio/')) return 'audio'
  if (ext === '.html' || ext === '.htm' || mime === 'text/html') return 'html'
  if (ext === '.md' || ext === '.markdown' || mime === 'text/markdown') return 'markdown'
  if (ext === '.csv' || mime === 'text/csv') return 'csv'
  if (
    CODE_EXTS.has(ext) ||
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('xml')
  ) {
    return 'code'
  }
  return 'other'
}

/**
 * Resolve a backend-returned `/sandbox-panel/<jwt>/...` or relative URL against
 * the active server profile's `baseUrl`.
 */
export function resolveServerPanelUrl(rawUrl: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl
  const cleanBase = baseUrl.replace(/\/+$/, '')
  if (!cleanBase) return rawUrl
  const cleanPath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`
  return `${cleanBase}${cleanPath}`
}

/**
 * Lightweight RFC-4180 CSV parser (capped at `maxRows` for responsive previews).
 */
export function parseCsvRows(text: string, maxRows = 200): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      if (rows.length >= maxRows) return rows
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      if (rows.length >= maxRows) return rows
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}
