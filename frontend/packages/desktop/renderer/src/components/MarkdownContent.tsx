import { useEffect, useId, useState, type ComponentPropsWithoutRef } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import remarkMath from 'remark-math'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import mermaid from 'mermaid'
import { Check, Copy } from 'lucide-react'
import type { ApiClient } from '@cubeplex/core'
import {
  fetchAuthenticatedMedia,
  needsAuthenticatedFetch,
  resolveServerMediaUrl,
} from '../lib/avatar'

interface MarkdownContentProps {
  content: string
  onOpenExternal?: (url: string) => void
  baseUrl?: string
  apiClient?: ApiClient | null
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: React.ReactNode } }).props
    return extractText(props?.children)
  }
  return ''
}

let mermaidQueue: Promise<void> = Promise.resolve()

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const result = mermaidQueue.then(task, task)
  mermaidQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

function useDocumentDarkMode(): boolean {
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  )
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const el = document.documentElement
    const obs = new MutationObserver(() => {
      setDark(el.classList.contains('dark'))
    })
    obs.observe(el, { attributes: true, attributeFilter: ['class'] })
    return () => obs.disconnect()
  }, [])
  return dark
}

function MermaidBlock({ code }: { code: string }) {
  const reactId = useId().replace(/:/g, '')
  const isDark = useDocumentDarkMode()
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    void enqueueMermaidRender(async () => {
      if (cancelled) return
      const container = document.createElement('div')
      container.style.position = 'fixed'
      container.style.left = '-99999px'
      container.style.top = '-99999px'
      document.body.appendChild(container)
      try {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: isDark ? 'dark' : 'default',
        })
        const res = await mermaid.render(`mmd-${reactId}-${isDark ? 'd' : 'l'}`, code, container)
        if (!cancelled) {
          setSvg(res.svg)
          setFailed(false)
        }
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        container.remove()
      }
    })
    return () => {
      cancelled = true
    }
  }, [code, reactId, isDark])

  if (failed || !svg) {
    return (
      <pre className="my-2.5 overflow-x-auto rounded-lg border border-border bg-muted/50 p-3 font-mono text-xs text-foreground">
        {code}
      </pre>
    )
  }

  return (
    <div
      className="my-2.5 flex justify-center overflow-x-auto rounded-lg border border-border bg-card p-3"
      // mermaid.render runs with securityLevel: 'strict'
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}

function CodeBlock({ className, children }: { className?: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState(false)
  const language = /language-([\w-]+)/.exec(className || '')?.[1] ?? ''
  const rawCode = extractText(children).replace(/\n$/, '')

  if (language.toLowerCase() === 'mermaid') {
    return <MermaidBlock code={rawCode} />
  }

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(rawCode)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => {})
  }

  return (
    <div className="my-2.5 overflow-hidden rounded-lg border border-border bg-muted/50">
      <div className="flex items-center justify-between border-b border-border bg-muted/70 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono">{language || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
        >
          {copied ? (
            <>
              <Check className="size-3 text-emerald-500" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="size-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-xs leading-relaxed">
        <code className={`font-mono ${className ?? 'text-foreground'}`}>{children}</code>
      </pre>
    </div>
  )
}

function MarkdownImage({
  src,
  alt,
  baseUrl,
  apiClient,
}: {
  src?: string
  alt?: string
  baseUrl?: string
  apiClient?: ApiClient | null
}) {
  const resolved = resolveServerMediaUrl(src, baseUrl)
  const shouldAuth = needsAuthenticatedFetch(resolved, baseUrl)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!resolved || !shouldAuth) {
      setBlobUrl(null)
      return
    }
    let cancelled = false
    let created: string | null = null
    const ac = new AbortController()
    void (async () => {
      try {
        const res = await fetchAuthenticatedMedia(apiClient, resolved, baseUrl, ac.signal)
        if (!res.ok) return
        const blob = await res.blob()
        if (cancelled) return
        created = URL.createObjectURL(blob)
        setBlobUrl(created)
      } catch {
        // Ignore image load failures
      }
    })()
    return () => {
      cancelled = true
      ac.abort()
      if (created) URL.revokeObjectURL(created)
    }
  }, [resolved, shouldAuth, apiClient, baseUrl])

  const finalSrc = shouldAuth ? blobUrl : resolved
  if (!finalSrc) return null

  return (
    <img
      src={finalSrc}
      alt={alt ?? ''}
      loading="lazy"
      className="my-2 max-h-96 max-w-full rounded-lg border border-border object-contain"
    />
  )
}

export function MarkdownContent({
  content,
  onOpenExternal,
  baseUrl,
  apiClient,
}: MarkdownContentProps) {
  return (
    <div className="desktop-markdown min-w-0 break-words text-sm leading-relaxed text-foreground">
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkBreaks, remarkMath]}
        rehypePlugins={[rehypeKatex, [rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          h1: ({ children }) => (
            <h1 className="mb-2 mt-4 text-lg font-semibold tracking-tight first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="mb-2 mt-3.5 text-base font-semibold tracking-tight first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mb-1.5 mt-3 text-sm font-semibold first:mt-0">{children}</h3>
          ),
          h4: ({ children }) => (
            <h4 className="mb-1 mt-2.5 text-sm font-medium first:mt-0">{children}</h4>
          ),
          p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
          ul: ({ children }) => (
            <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>
          ),
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-2.5 border-l-2 border-primary/50 pl-3 text-muted-foreground">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-3 border-border" />,
          a: ({ href, children }: ComponentPropsWithoutRef<'a'>) => (
            <a
              href={href}
              onClick={(e) => {
                if (href && /^https?:\/\//i.test(href) && onOpenExternal) {
                  e.preventDefault()
                  onOpenExternal(href)
                }
              }}
              rel="noopener noreferrer"
              target="_blank"
              className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
            >
              {children}
            </a>
          ),
          img: ({ src, alt }: ComponentPropsWithoutRef<'img'>) => (
            <MarkdownImage
              src={typeof src === 'string' ? src : undefined}
              alt={alt}
              baseUrl={baseUrl}
              apiClient={apiClient}
            />
          ),
          table: ({ children }) => (
            <div className="my-2.5 overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="border-b border-border bg-muted/60 font-medium text-foreground">
              {children}
            </thead>
          ),
          tbody: ({ children }) => <tbody className="divide-y divide-border">{children}</tbody>,
          th: ({ children }) => <th className="px-3 py-1.5 font-medium">{children}</th>,
          td: ({ children }) => <td className="px-3 py-1.5 align-top">{children}</td>,
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children, ...props }: ComponentPropsWithoutRef<'code'>) => {
            const isBlock = Boolean(className) || extractText(children).includes('\n')
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>
            }
            return (
              <code
                className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground"
                {...props}
              >
                {children}
              </code>
            )
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
