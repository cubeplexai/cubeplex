import { useEffect, useRef, useState } from 'react'
import { Loader2, ZoomIn, ZoomOut } from 'lucide-react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api'
import type { DesktopLocale } from '@shared/types'

let workerConfigured = false

async function loadPdfjs() {
  const pdfjsLib = await import('pdfjs-dist')
  if (!workerConfigured) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url,
    ).toString()
    workerConfigured = true
  }
  return pdfjsLib
}

interface DesktopPdfPreviewProps {
  data: Uint8Array
  locale?: DesktopLocale
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  targetWidth,
}: {
  pdf: PDFDocumentProxy
  pageNumber: number
  targetWidth: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let cancelled = false
    let renderTask: RenderTask | null = null

    void (async () => {
      try {
        const page = await pdf.getPage(pageNumber)
        if (cancelled) return
        const unscaled = page.getViewport({ scale: 1 })
        const scale = Math.max(0.25, targetWidth / unscaled.width)
        const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
        const viewport = page.getViewport({ scale: scale * dpr })
        const canvas = canvasRef.current
        if (!canvas || cancelled) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return

        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`

        renderTask = page.render({ canvasContext: ctx, viewport, canvas })
        await renderTask.promise
      } catch {
        // Ignore cancelled renders on resize/unmount.
      }
    })()

    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [pdf, pageNumber, targetWidth])

  return (
    <div className="rounded bg-white shadow-sm ring-1 ring-black/5">
      <canvas ref={canvasRef} className="block rounded" />
    </div>
  )
}

export function DesktopPdfPreview({ data, locale = 'en' }: DesktopPdfPreviewProps) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [scale, setScale] = useState(1.0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [containerWidth, setContainerWidth] = useState(320)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0
      if (w > 0) setContainerWidth(w)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let cancelled = false
    let loadingTask: { destroy: () => Promise<void> } | null = null
    setLoading(true)
    setError(null)
    setPdf(null)
    setNumPages(0)

    void (async () => {
      try {
        const pdfjsLib = await loadPdfjs()
        if (cancelled) return
        // Pass a copy so pdfjs worker transfer does not detach the caller's Uint8Array.
        const task = pdfjsLib.getDocument({ data: data.slice() })
        loadingTask = task
        const doc = await task.promise
        if (cancelled) return
        setPdf(doc)
        setNumPages(doc.numPages)
        setLoading(false)
      } catch (err: unknown) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : locale === 'zh'
                ? 'PDF 加载失败'
                : 'Failed to load PDF',
          )
          setLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
      if (loadingTask) void loadingTask.destroy()
    }
  }, [data, locale])

  const targetWidth = Math.max(180, (containerWidth - 24) * scale)

  return (
    <div
      ref={containerRef}
      className="flex min-h-[380px] flex-1 flex-col overflow-hidden rounded-md border border-border bg-muted/30"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground">
        <span className="tabular-nums">
          {numPages > 0
            ? locale === 'zh'
              ? `共 ${numPages} 页`
              : `${numPages} ${numPages === 1 ? 'page' : 'pages'}`
            : 'PDF'}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={scale <= 0.5}
            onClick={() => setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)))}
            aria-label="Zoom out"
            className="rounded p-1 text-foreground hover:bg-muted disabled:opacity-30"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <span className="min-w-[2.5rem] text-center tabular-nums">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            disabled={scale >= 3}
            onClick={() => setScale((s) => Math.min(3, +(s + 0.25).toFixed(2)))}
            aria-label="Zoom in"
            className="rounded p-1 text-foreground hover:bg-muted disabled:opacity-30"
          >
            <ZoomIn className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>{locale === 'zh' ? '正在渲染 PDF…' : 'Rendering PDF…'}</span>
          </div>
        ) : error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive">
            {error}
          </div>
        ) : pdf ? (
          <div className="flex flex-col items-center gap-3">
            {Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNumber) => (
              <PdfPageCanvas
                key={pageNumber}
                pdf={pdf}
                pageNumber={pageNumber}
                targetWidth={targetWidth}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
