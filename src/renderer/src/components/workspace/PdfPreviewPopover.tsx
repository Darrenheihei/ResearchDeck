import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PageViewport } from 'pdfjs-dist'
import { FileWarning, FileX, Minus, Plus } from 'lucide-react'
import type { PdfRefResolution } from '@shared/types'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { revealablePath } from '../../lib/ui'
import {
  extractPageText,
  locatePassage,
  passageBoxes,
  selectionStrips,
  viewportBoxes,
  type Box
} from './pdfText'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/** A cited passage to show in the preview: the page it is on and its search
 * key (with the quote's length, when the entry carries it). */
export interface CitationFocus {
  page: number
  search: string
  len?: number
}

const ZOOM_MIN = 0.4
const ZOOM_MAX = 4

function zoomStepIn(zoom: number): number {
  return Math.min(ZOOM_MAX, zoom * 1.25)
}

function zoomStepOut(zoom: number): number {
  return Math.max(ZOOM_MIN, zoom / 1.25)
}

/**
 * Floating preview: zoomable mini viewer over all pages (pdf.js), used for
 * the ⌘-hover of a PDF property and of a citation. With a `focus`, the cited
 * page renders first and is scrolled into view, and its passage is
 * highlighted over the canvas — the same strip geometry and the same matching
 * rules as the full viewer, computed from pdf.js's text items (a canvas has
 * no text layer to paint over). A reference that can't be rendered — a file
 * outside the vault, a missing one, one that is not a PDF, or a web page —
 * shows a notice in place of the pages.
 */
export function PdfPreviewPopover({
  vaultId,
  resolved,
  rect,
  onReveal,
  onMouseEnter,
  onMouseLeave,
  focus = null
}: {
  vaultId: string
  resolved: PdfRefResolution
  rect: DOMRect
  onReveal: () => void
  onMouseEnter: () => void
  onMouseLeave: () => void
  focus?: CitationFocus | null
}): React.JSX.Element {
  const pagesRef = useRef<HTMLDivElement | null>(null)
  const docRef = useRef<PDFDocumentProxy | null>(null)
  const docTaskRef = useRef<PDFDocumentLoadingTask | null>(null)
  /** The focus page's highlight, in PDF user space, located once per document. */
  const highlightRef = useRef<{ page: number; boxes: Box[] } | null>(null)
  const zoomRef = useRef(1)
  const crispTimerRef = useRef<number | null>(null)
  const [zoom, setZoom] = useState(1)
  const width = 480
  const height = 340
  // Vault PDFs preview via pdf.js; other refs (outside the vault, missing, not
  // a PDF, a URL) show a notice.
  const relPath = resolved.kind === 'vault' ? resolved.relPath : ''
  const revealPath = revealablePath(resolved)
  const notice =
    resolved.kind === 'external'
      ? {
          Icon: FileWarning,
          text: 'This PDF couldn\u2019t be previewed as it is not stored in the vault.'
        }
      : resolved.kind === 'missing'
        ? {
            Icon: FileWarning,
            text: 'This PDF couldn\u2019t be previewed \u2014 the file could not be found.'
          }
        : resolved.kind === 'not-pdf' || resolved.kind === 'url'
          ? { Icon: FileX, text: 'Not PDF content, cannot be previewed' }
          : null
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
  const top =
    rect.bottom + height + 8 > window.innerHeight
      ? Math.max(8, rect.top - height - 8)
      : rect.bottom + 8
  const focusKey = focus === null ? '' : `${focus.page}|${focus.search}|${focus.len ?? ''}`

  // The page's wrapper (created with its canvas on first render) holds the
  // canvas and the highlight overlay, positioned over it.
  const pageWrapper = (container: HTMLDivElement, n: number): HTMLDivElement | null => {
    let wrap = container.querySelector<HTMLDivElement>(`div[data-page="${n}"]`)
    if (wrap === null) {
      wrap = document.createElement('div')
      wrap.dataset.page = String(n)
      wrap.className = 'md-pdf-preview-page-wrap'
      const canvas = document.createElement('canvas')
      canvas.dataset.page = String(n)
      canvas.className = 'md-pdf-preview-page'
      const overlay = document.createElement('div')
      overlay.className = 'md-pdf-preview-hl'
      wrap.append(canvas, overlay)
      container.appendChild(wrap)
    }
    return wrap
  }

  /** Paints the focus page's highlight over its canvas for this viewport,
   * remembering the zoom it was painted at so live rescaling can follow. */
  const paintHighlight = (
    wrap: HTMLDivElement,
    viewport: PageViewport,
    n: number,
    paintedZoom: number
  ): void => {
    const overlay = wrap.querySelector<HTMLDivElement>('.md-pdf-preview-hl')
    if (overlay === null) return
    overlay.replaceChildren()
    overlay.style.transform = 'none'
    const highlight = highlightRef.current
    if (highlight === null || highlight.page !== n) return
    const strips = selectionStrips(viewportBoxes(highlight.boxes, viewport), 0.5)
    for (const strip of strips) {
      const div = document.createElement('div')
      div.style.left = `${strip.left}px`
      div.style.top = `${strip.top}px`
      div.style.width = `${strip.right - strip.left}px`
      div.style.height = `${strip.bottom - strip.top}px`
      overlay.append(div)
    }
    overlay.dataset.zoom = String(paintedZoom)
  }
  // Renders one page into its canvas (creating the wrapper if needed) at
  // displayWidth, using the device pixel ratio for crisp output, and repaints
  // the highlight over it when this is the focus page.
  const renderPage = async (
    doc: PDFDocumentProxy,
    n: number,
    container: HTMLDivElement,
    displayWidth: number
  ): Promise<void> => {
    const page = await doc.getPage(n)
    const unit = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: displayWidth / unit.width })
    const wrap = pageWrapper(container, n)
    const canvas =
      wrap === null ? null : wrap.querySelector<HTMLCanvasElement>(`canvas[data-page="${n}"]`)
    if (wrap === null || canvas === null) return
    // Remember the zoom-1 display width (the same base a full re-render
    // uses) so instant rescaling lands exactly where the crisp render will.
    canvas.dataset.unitWidth = String(Math.floor(width - 24))
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.floor(viewport.width * dpr)
    canvas.height = Math.floor(viewport.height * dpr)
    canvas.style.width = `${Math.floor(viewport.width)}px`
    canvas.style.height = `${Math.floor(viewport.height)}px`
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    ctx.scale(dpr, dpr)
    await page.render({ canvas, canvasContext: ctx, viewport }).promise
    paintHighlight(wrap, viewport, n, displayWidth / Math.floor(width - 24))
  }

  /** Locates the focus passage on its page, in PDF user space. */
  const locateHighlight = async (doc: PDFDocumentProxy): Promise<void> => {
    if (focus === null || focus.search.trim() === '') return
    if (focus.page < 1 || focus.page > doc.numPages) return
    const text = await extractPageText(await doc.getPage(focus.page), focus.page)
    const range = locatePassage(text, focus.search, focus.len ?? 0)
    highlightRef.current =
      range === null
        ? null
        : { page: focus.page, boxes: passageBoxes(text, range.start, range.end) }
  }

  // Load the document, then build the page canvases once — the focus page
  // first, scrolled into view as soon as it is up. Zoom changes do NOT
  // rebuild — the effects below rescale the existing canvases live and
  // re-render them crisply after the gesture settles.
  useEffect(() => {
    if (resolved.kind !== 'vault') return
    let cancelled = false
    const build = async (): Promise<void> => {
      const container = pagesRef.current
      if (container === null) return
      container.innerHTML = ''
      docRef.current = null
      highlightRef.current = null
      try {
        const res = await window.api.vault.readFile({ id: vaultId, relPath })
        if (!res.ok) throw new Error(res.error.message)
        const task = pdfjsLib.getDocument({ data: new Uint8Array(res.data) })
        docTaskRef.current = task
        const doc = await task.promise
        if (cancelled) {
          await task.destroy()
          return
        }
        // Keep the parsed document around so live zoom re-renders don't
        // have to re-read and re-parse the file.
        docRef.current = doc
        await locateHighlight(doc)
        if (cancelled) return
        const pages = Array.from({ length: doc.numPages }, (_, i) => i + 1)
        const first =
          focus !== null && focus.page >= 1 && focus.page <= doc.numPages ? focus.page : 1
        // Wrappers go in page order (created empty), so the pages stay in
        // sequence whichever renders first; the focus page renders first.
        for (const n of pages) pageWrapper(container, n)
        const scrollToFocus = (): void => {
          const wrap = container.querySelector<HTMLElement>(`div[data-page="${first}"]`)
          if (wrap !== null) container.scrollTop = wrap.offsetTop - container.offsetTop - 8
        }
        for (const n of focus === null ? pages : [first, ...pages.filter((p) => p !== first)]) {
          if (cancelled) return
          await renderPage(doc, n, container, (width - 24) * zoomRef.current)
          // Pages before the focus page push it down as they come up.
          if (focus !== null) scrollToFocus()
        }
      } catch (err) {
        if (!cancelled) console.error('[preview] PDF preview failed:', err)
      }
    }
    void build()
    return () => {
      cancelled = true
      docRef.current = null
      highlightRef.current = null
      const t = docTaskRef.current
      docTaskRef.current = null
      if (t !== null) void t.destroy()
    }
    // `focus` arrives as a fresh object each hover; `focusKey` is its stable
    // form, and `renderPage`/`locateHighlight` only read refs and props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relPath, resolved, vaultId, focusKey])

  // Ctrl/⌘ + mouse wheel (trackpad pinch) zooms; a plain two-finger wheel
  // scrolls the pages.
  useEffect(() => {
    const container = pagesRef.current
    if (container === null) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      // Damped, proportional zoom — trackpads fire many small events per
      // gesture, so scale by deltaY (capped per event) like the main viewer.
      const delta = Math.max(-40, Math.min(40, e.deltaY))
      setZoom((z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z * Math.exp(-delta * 0.004))))
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => container.removeEventListener('wheel', onWheel)
  }, [])

  // Zoom changes: rescale the existing canvases instantly (the old bitmap
  // stays visible, CSS-scaled — the highlight overlay scales with it), then
  // re-render them crisply once the gesture settles — pages remain visible
  // throughout the whole zoom gesture.
  useEffect(() => {
    if (resolved.kind !== 'vault') return
    zoomRef.current = zoom
    const container = pagesRef.current
    if (container === null) return
    for (const wrap of Array.from(container.querySelectorAll<HTMLDivElement>('div[data-page]'))) {
      const canvas = wrap.querySelector<HTMLCanvasElement>('canvas[data-page]')
      const overlay = wrap.querySelector<HTMLElement>('.md-pdf-preview-hl')
      const unitWidth = Number(canvas?.dataset.unitWidth ?? 0)
      if (unitWidth <= 0 || canvas === null) continue
      canvas.style.width = `${Math.floor(unitWidth * zoom)}px`
      // Drop the inline height from the render-time scale so the canvas
      // keeps its bitmap aspect while rescaling.
      canvas.style.height = 'auto'
      if (overlay !== null) {
        const painted = Number(overlay.dataset.zoom ?? 0)
        const ratio = painted > 0 ? zoom / painted : 1
        overlay.style.transform = ratio === 1 ? 'none' : `scale(${ratio})`
      }
    }

    if (crispTimerRef.current !== null) window.clearTimeout(crispTimerRef.current)
    crispTimerRef.current = window.setTimeout(() => {
      crispTimerRef.current = null
      const doc = docRef.current
      const container = pagesRef.current
      if (doc === null || container === null) return
      void (async () => {
        try {
          for (let n = 1; n <= doc.numPages; n++) {
            await renderPage(doc, n, container, (width - 24) * zoomRef.current)
          }
        } catch (err) {
          console.error('[preview] PDF preview failed:', err)
        }
      })()
    }, 250)
    // `renderPage` only reads refs and props; the effect re-runs on zoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relPath, resolved, zoom])

  return (
    <div
      className="md-pdf-preview"
      style={{ left, top, width, height }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {notice !== null ? (
        // Something the pdf.js reader can't render — a file outside the
        // vault, a missing file, a file that is not a PDF, or a web page —
        // explain, and point at the OS file manager when there is something
        // to reveal.
        <div className="md-pdf-preview-note">
          <notice.Icon className="md-pdf-preview-note-icon" />
          <p>{notice.text}</p>
          {revealPath !== null && (
            <button type="button" className="md-pdf-preview-note-link" onClick={onReveal}>
              Click to see it in Finder / File Explorer
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="md-pdf-preview-bar">
            <button
              type="button"
              className="md-pdf-preview-btn"
              title="Zoom out"
              onClick={() => {
                setZoom((z) => zoomStepOut(z))
              }}
            >
              <Minus className="md-pdf-preview-btn-icon" />
            </button>
            <span className="md-pdf-preview-zoom">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="md-pdf-preview-btn"
              title="Zoom in"
              onClick={() => {
                setZoom((z) => zoomStepIn(z))
              }}
            >
              <Plus className="md-pdf-preview-btn-icon" />
            </button>
          </div>
          <div ref={pagesRef} className="md-pdf-preview-pages" />
        </>
      )}
    </div>
  )
}
