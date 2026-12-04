import type { PageViewport, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

/**
 * Flattens text for PDF search: case-folded, with all whitespace removed, so a
 * phrase matches however the PDF spaces its words — line ends, kerning splits
 * and visually positioned word gaps carry no space characters in the page's
 * text stream, and the citation key (rebuilt from a visual selection) sees
 * them differently. Hyphens (hard, soft, non-breaking) are dropped along
 * with any whitespace right after them, so words hyphen-split across lines or
 * pages ("ro-bustly") match their unbroken form. The query is normalized the
 * same way, so typed hyphens ("well-known") and spacing still match. `map`
 * maps each normalized index back to its source index in `text`; a match's
 * raw range spans whatever the normalized view skipped, so its highlight
 * covers the whole passage, spaces included.
 *
 * Shared by the PDF viewer (which matches page text with it), the citation
 * hover preview (which highlights a passage on a bare canvas with it) and
 * citation entries (which measure a quote with it, so the viewer knows how far
 * past the search key the passage runs).
 */
export function normalizeForSearch(text: string): { norm: string; map: number[] } {
  let norm = ''
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    const raw = text[i]
    if (raw === '-' || raw === '\u00ad' || raw === '\u2011') {
      // Hyphenation join: drop the hyphen and any whitespace right after it.
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (j > i + 1) i = j - 1
      continue
    }
    if (/\s/.test(raw)) continue
    // One source char may fold to several (e.g. "İ" → "i̇"): map each of
    // them to the same source index so norm and map stay index-aligned.
    const low = raw.toLowerCase()
    norm += low
    for (let k = 0; k < low.length; k++) map.push(i)
  }
  return { norm, map }
}

/** Normalized text of one page, used for search matching. */
export interface PageText {
  page: number
  raw: string
  norm: string
  map: number[]
  rawLen: number
  /** Text items with content — with `rawLen`, the signature the text layer
   * must match to be painted (see `layerIsAligned` in PdfViewer). */
  nonEmpty: number
  /** The non-empty text items with their raw offsets and placement, for
   * highlighting without a text layer (the hover preview). */
  items: PageTextItem[]
}

/** One non-empty pdf.js text item, placed in PDF user space. */
export interface PageTextItem {
  str: string
  /** Raw offset of the item's first character. */
  start: number
  /** pdf.js transform `[a, b, c, d, e, f]`: (e, f) is the baseline start. */
  transform: number[]
  /** Advance width and font height in user space. */
  width: number
  height: number
}

/**
 * Extracts and normalizes a page's text for search matching. Matching always
 * uses getTextContent (stable, dedup-free counts). The page's span/char
 * signature travels with the text, so the painter can verify a text layer
 * against it when the layer is built (`layerIsAligned` in PdfViewer).
 *
 * Line ends are word boundaries: a PDF's text carries no whitespace there, so
 * the last word of a line would fuse with the first word of the next ("deep"
 * + "learning"). pdf.js flags the last item of a line (`hasEOL`) and marks
 * the same place in the text layer with a `<br>` (`isLineBreak` in PdfViewer),
 * so a separator is added here exactly where the layer gets one — offsets stay
 * in sync. The layer appends a span per non-empty item and a `<br>` per hasEOL
 * item, and a `<br>` only separates text when it directly follows a span
 * (`textNodesOf` counts it there), which is what the loop below mirrors.
 */
export async function extractPageText(pdfPage: PDFPageProxy, page: number): Promise<PageText> {
  const content = await pdfPage.getTextContent()
  let raw = ''
  let nonEmpty = 0
  let lastIsSpan = false
  const items: PageTextItem[] = []
  for (const item of content.items) {
    if (!('str' in item)) continue
    if (item.str !== '') {
      items.push({
        str: item.str,
        start: raw.length,
        transform: item.transform,
        width: item.width,
        height: item.height
      })
      raw += item.str
      nonEmpty++
      lastIsSpan = true
    }
    if (item.hasEOL) {
      if (lastIsSpan) raw += ' '
      lastIsSpan = false
    }
  }
  const { norm, map } = normalizeForSearch(raw)
  return { page, raw, norm, map, rawLen: raw.length, nonEmpty, items }
}

/**
 * A page's extracted text, cached per document: the citation's page scan and
 * its whole-document fallback — and every keystroke in the search bar — reuse
 * the extraction instead of running getTextContent again.
 */
export async function pageTextOf(
  cache: WeakMap<PDFDocumentProxy, Map<number, PageText>>,
  doc: PDFDocumentProxy,
  page: number
): Promise<PageText> {
  let pages = cache.get(doc)
  if (!pages) {
    pages = new Map()
    cache.set(doc, pages)
  }
  const hit = pages.get(page)
  if (hit) return hit
  const text = await extractPageText(await doc.getPage(page), page)
  pages.set(page, text)
  return text
}

/**
 * Raw end offset of a passage that starts at normalized index `at` and runs
 * `count` normalized characters: the character after its last one, extended
 * to the end of that word so the highlight never stops mid-word (bounded —
 * raw text may fuse words without spaces), and clamped to the page: a passage
 * that runs past the page ends at its bottom.
 */
export function passageEnd(text: PageText, at: number, count: number): number {
  const last = Math.min(at + count, text.norm.length) - 1
  let end = last >= at ? text.map[last] + 1 : text.rawLen
  const limit = Math.min(text.rawLen, end + 24)
  while (end < limit && !/\s/.test(text.raw[end])) end++
  return end
}

/**
 * Raw range of the passage a search key stands for on a page: the full key
 * where it matches (normalized here, so callers pass the key as written),
 * else a shorter head of it (the quote may straddle a stream-order oddity —
 * a footnote or an inline formula interleaved between two of its lines) —
 * in either case stretched over `span` normalized characters (the key's
 * length, or the quote's when the entry carries it). Null when nothing
 * matches.
 */
export function locatePassage(
  text: PageText,
  search: string,
  span: number
): { start: number; end: number } | null {
  const needle = normalizeForSearch(search).norm
  if (needle === '') return null
  const want = Math.max(needle.length, span)
  for (const head of [needle.length, 48, 32, 24]) {
    if (head > needle.length) continue
    const at = text.norm.indexOf(needle.slice(0, head))
    if (at === -1) continue
    return { start: text.map[at], end: passageEnd(text, at, want) }
  }
  return null
}

// ---------------------------------------------------------------------------
// Highlight geometry
// ---------------------------------------------------------------------------

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * Rects → highlight strips that never overlap.
 *
 * The rects cover each text run's font content box (ascent + descent of the
 * fallback font), which is taller than a PDF's line pitch, so neighbouring
 * lines overlap and a translucent highlight doubles into darker bands. Rects
 * are grouped into visual lines (a vertical overlap of at least half the
 * shorter rect, or a centre inside the line); each line's runs are merged
 * horizontally when separated by at most `spaceSlack` times the line height —
 * the default, 0.3, is a space, so the words of a highlighted passage fuse
 * into one continuous strip while a column gutter stays a gap — and
 * consecutive lines whose boxes overlap are split at the midpoint, so the
 * strips abut exactly: no gap, no double-painted overlap.
 */
export function selectionStrips(rects: Box[], spaceSlack = 0.3): Box[] {
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left)
  const lines: Array<{ top: number; bottom: number; runs: Box[] }> = []
  for (const rect of sorted) {
    const line = lines[lines.length - 1]
    if (line) {
      const overlap = Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top)
      const shorter = Math.min(line.bottom - line.top, rect.bottom - rect.top)
      const centre = (rect.top + rect.bottom) / 2
      if (overlap >= 0.5 * shorter || (centre >= line.top && centre <= line.bottom)) {
        line.runs.push(rect)
        line.top = Math.min(line.top, rect.top)
        line.bottom = Math.max(line.bottom, rect.bottom)
        continue
      }
    }
    lines.push({ top: rect.top, bottom: rect.bottom, runs: [rect] })
  }
  // Split overlapping neighbours at their midpoint. Uses the previous line's
  // already-adjusted bottom, so a run of tight lines shares the overlap evenly
  // and every strip ends up one line pitch tall.
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1]
    const line = lines[i]
    if (line.top < prev.bottom) {
      const mid = (prev.bottom + line.top) / 2
      prev.bottom = mid
      line.top = mid
    }
  }
  const strips: Box[] = []
  for (const line of lines) {
    if (line.bottom - line.top < 0.5) continue
    const slack = Math.max(spaceSlack > 0 ? 1 : 0, spaceSlack * (line.bottom - line.top))
    const runs = [...line.runs].sort((a, b) => a.left - b.left)
    const merged: Box[] = []
    for (const run of runs) {
      const last = merged[merged.length - 1]
      if (last && run.left <= last.right + slack) last.right = Math.max(last.right, run.right)
      else merged.push({ left: run.left, right: run.right, top: line.top, bottom: line.bottom })
    }
    strips.push(...merged)
  }
  return strips
}

/**
 * Split strips that overlap both horizontally and vertically at their
 * midpoint — the same rule `selectionStrips` applies within one set, here
 * across sets (e.g. two search matches on adjacent lines). In place.
 */
export function splitOverlaps<T extends Box>(strips: T[]): void {
  const sorted = [...strips].sort((a, b) => a.top - b.top)
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]
    for (let j = 0; j < i; j += 1) {
      const prev = sorted[j]
      const across = Math.min(prev.right, cur.right) - Math.max(prev.left, cur.left)
      if (across <= 0 || cur.top >= prev.bottom) continue
      const mid = (prev.bottom + cur.top) / 2
      prev.bottom = mid
      cur.top = mid
    }
  }
}

/** Paints strips as positioned overlay divs on a page wrapper. */
export function appendStrips(wrapper: HTMLElement, strips: Box[], className: string): void {
  for (const strip of strips) {
    const div = document.createElement('div')
    div.className = className
    div.style.left = `${strip.left}px`
    div.style.top = `${strip.top}px`
    div.style.width = `${strip.right - strip.left}px`
    div.style.height = `${strip.bottom - strip.top}px`
    wrapper.append(div)
  }
}

/**
 * Boxes (in PDF user space) for the raw range [start, end) of a page's text
 * items: the exact substring horizontally (an item's glyphs advance over its
 * `width`, so a character range maps to the same fraction of it) and the
 * font's glyph box vertically — baseline −0.25·h to baseline +0.8·h — for
 * horizontal text. The caller converts them to display coordinates and merges
 * them into line strips (`viewportBoxes`, then `selectionStrips`).
 */
export function passageBoxes(text: PageText, start: number, end: number): Box[] {
  const boxes: Box[] = []
  for (const item of text.items) {
    const len = item.str.length
    if (len === 0 || item.start + len <= start || item.start >= end) continue
    const x = item.transform[4]
    const y = item.transform[5]
    const frac0 = (Math.max(start, item.start) - item.start) / len
    const frac1 = (Math.min(end, item.start + len) - item.start) / len
    const h = item.height > 0 ? item.height : Math.abs(item.transform[3]) || 10
    boxes.push({
      left: x + item.width * frac0,
      right: x + item.width * frac1,
      // PDF space has y up: the glyph box spans from below the baseline (the
      // descender) up to the ascender.
      top: y + 0.8 * h,
      bottom: y - 0.25 * h
    })
  }
  return boxes
}

/** PDF-space boxes (y up) → viewport space (y down, CSS px). */
export function viewportBoxes(boxes: Box[], viewport: PageViewport): Box[] {
  return boxes.map((box) => {
    const [x0, y0] = viewport.convertToViewportPoint(box.left, box.top)
    const [x1, y1] = viewport.convertToViewportPoint(box.right, box.bottom)
    return { left: x0, right: x1, top: Math.min(y0, y1), bottom: Math.max(y0, y1) }
  })
}
