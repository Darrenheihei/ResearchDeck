import { useCallback, useEffect, useRef, useState } from 'react'
import type { PageViewport, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import type { PdfCitationPayload } from '@shared/types'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
// Vendored from sindresorhus/word-list (MIT; atebits/Words en.txt, ~275k entries).
import wordsUrl from '../../assets/words-en.txt?url'
import { btnIcon } from '../../lib/ui'
import { ChevronDownIcon, ChevronUpIcon, MinusIcon, PlusIcon, SearchIcon, XIcon } from '../icons'
import { normalizeForSearch } from './pdfText'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

interface PdfViewerProps {
  vaultId: string
  relPath: string
  /** Page to scroll to when set — a citation targeting this tab, or a restored
   * session (see `openFile`). */
  page?: number
  /** A passage to highlight once the document is ready (a citation's search
   * key): run as a search without opening the search bar. */
  search?: string
  /** How long the cited passage is, in normalized characters — the key is
   * only its first words, and this says how far past it the highlight runs
   * (a citation entry's `len`; absent for older entries and plain searches). */
  len?: number
}

const BASE_MAX = 896 // fit-width cap (max-w-4xl), keeps pages sane on wide panes
const ZOOM_MIN = 0.5
const ZOOM_MAX = 3
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]

function zoomStepIn(zoom: number | null): number {
  const current = zoom ?? 1
  return ZOOM_STEPS.find((step) => step > current + 0.001) ?? ZOOM_MAX
}

function zoomStepOut(zoom: number | null): number {
  const current = zoom ?? 1
  return [...ZOOM_STEPS].reverse().find((step) => step < current - 0.001) ?? ZOOM_MIN
}

function clampZoom(zoom: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
}

function zoomLabel(zoom: number | null): string {
  return `${Math.round((zoom ?? 1) * 100)}%`
}

/** Scales a built text layer so it stays aligned with the rescaled page. */
function rescaleTextLayer(wrapper: HTMLDivElement, displayWidth: number): void {
  const textDiv = wrapper.querySelector<HTMLDivElement>('.textLayer')
  const built = Number(textDiv?.dataset.renderWidth ?? 0)
  if (!textDiv || !(built > 0)) return
  const ratio = displayWidth / built
  textDiv.style.transform = ratio === 1 ? 'none' : `scale(${ratio})`
}

/** Standalone page-number text, optionally decorated ("12", "- 3 -", "xiv"). */
const PAGE_NUMBER_RE = /^(?:[-–—·•\s])*(?:\d{1,4}|[ivxlcdm]{1,7})(?:[-–—·•\s])*$/i

/**
 * A pdf.js line-end marker: the `<br role="presentation">` the text layer
 * appends after an item flagged `hasEOL`. The viewer's own paragraph markers
 * carry `data-para-break` and are not line ends for search purposes.
 */
function isLineBreak(node: Node | null): node is HTMLBRElement {
  return node instanceof HTMLBRElement && node.dataset.paraBreak === undefined
}

interface LayerTextNode {
  node: Text
  /** Raw offset of the node's first character (see `textNodesOf`). */
  start: number
  len: number
}

/**
 * A text layer's text nodes in reading order with their raw offsets — the
 * scheme `extractPageText` produces: each span's text, plus one separator per
 * pdf.js line-end marker. Search pieces and the persisted text selection are
 * expressed in these offsets and mapped back onto the DOM with `pieceRanges`,
 * so both survive a layer rebuild (zoom) unchanged.
 */
function textNodesOf(layer: Element): { nodes: LayerTextNode[]; length: number } {
  const nodes: LayerTextNode[] = []
  let acc = 0
  for (const span of layer.querySelectorAll('span')) {
    const node = span.firstChild
    if (!(node instanceof Text)) continue
    nodes.push({ node, start: acc, len: node.length })
    acc += node.length
    // A run of trailing <br>s has no span after it: only the one directly
    // following a span counts (that is where extractPageText puts one).
    if (isLineBreak(span.nextElementSibling)) acc += 1
  }
  return { nodes, length: acc }
}

/** DOM ranges covering the raw offsets [start, end) of a text layer. */
function pieceRanges(layer: Element, start: number, end: number): Range[] {
  const ranges: Range[] = []
  for (const { node, start: at, len } of textNodesOf(layer).nodes) {
    if (at + len <= start || at >= end) continue
    const range = new Range()
    range.setStart(node, Math.max(0, start - at))
    range.setEnd(node, Math.min(end - at, len))
    ranges.push(range)
  }
  return ranges
}

/** First offset of `node` at or after the range start (binary search over
 * `comparePoint`, whose result is monotonic along a text node). */
function coveredStart(range: Range, node: Text): number {
  if (range.comparePoint(node, 0) !== -1) return 0
  let lo = 0
  let hi = node.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (range.comparePoint(node, mid) === -1) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Last offset of `node` at or before the range end. */
function coveredEnd(range: Range, node: Text): number {
  if (range.comparePoint(node, node.length) !== 1) return node.length
  let lo = 0
  let hi = node.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (range.comparePoint(node, mid) === 1) hi = mid - 1
    else lo = mid
  }
  return lo
}

/** One raw-character match range on a page. */
interface SearchPiece {
  page: number
  start: number
  end: number
}

interface SearchMatch {
  /** Raw ranges in reading order; a hyphen-split match has two pieces. */
  pieces: SearchPiece[]
  /** Live DOM ranges built from the pieces against the text layer. */
  dom: Range[]
}

/** Normalized text of one page, used for search matching. */
interface PageText {
  page: number
  raw: string
  norm: string
  map: number[]
  rawLen: number
  /** Text items with content — with `rawLen`, the signature the text layer
   * must match to be painted (see `layerIsAligned`). */
  nonEmpty: number
}

/** Whether a built text layer is consistent with the extraction (span count
 * + char length). Inconsistent layers carry duplicated or partial text, so
 * painting them would produce false highlights. Checked at paint time, so a
 * highlight can go up the moment its page's layer is built. */
function layerIsAligned(layer: Element, stats: PageText): boolean {
  return (
    layer.querySelectorAll('span').length === stats.nonEmpty &&
    textNodesOf(layer).length === stats.rawLen
  )
}

/**
 * Extracts and normalizes a page's text for search matching. Matching always
 * uses getTextContent (stable, dedup-free counts). The page's span/char
 * signature travels with the text, so the painter can verify a text layer
 * against it when the layer is built (`layerIsAligned`).
 *
 * Line ends are word boundaries: a PDF's text carries no whitespace there, so
 * the last word of a line would fuse with the first word of the next ("deep"
 * + "learning"). pdf.js flags the last item of a line (`hasEOL`) and marks
 * the same place in the text layer with a `<br>` (`isLineBreak`), so a
 * separator is added here exactly where the layer gets one — offsets stay in
 * sync. The layer appends a span per non-empty item and a `<br>` per hasEOL
 * item, and a `<br>` only separates text when it directly follows a span
 * (`textNodesOf` counts it there), which is what the loop below mirrors.
 */
async function extractPageText(pdfPage: PDFPageProxy, page: number): Promise<PageText> {
  const content = await pdfPage.getTextContent()
  let raw = ''
  let nonEmpty = 0
  let lastIsSpan = false
  for (const item of content.items) {
    if (!('str' in item)) continue
    if (item.str !== '') {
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
  return { page, raw, norm, map, rawLen: raw.length, nonEmpty }
}

/**
 * A page's extracted text, cached per document: the citation's page scan and
 * its whole-document fallback — and every keystroke in the search bar — reuse
 * the extraction instead of running getTextContent again.
 */
async function pageTextOf(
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
function passageEnd(text: PageText, at: number, count: number): number {
  const last = Math.min(at + count, text.norm.length) - 1
  let end = last >= at ? text.map[last] + 1 : text.rawLen
  const limit = Math.min(text.rawLen, end + 24)
  while (end < limit && !/\s/.test(text.raw[end])) end++
  return end
}

/** Locates a selection boundary inside a text-layer span, as a character
    offset within the span's text; null when the boundary is not inside a
    span (nothing to clip). */
function boundaryInSpan(
  container: Node | null,
  offset: number
): { span: HTMLSpanElement; at: number } | null {
  let span: HTMLSpanElement | null = null
  let at = offset
  if (container instanceof Text) {
    const parent = container.parentElement
    if (parent instanceof HTMLSpanElement) span = parent
  } else if (container instanceof HTMLSpanElement) {
    // Element boundary: offset counts child nodes before it — before the
    // first child is the span start, after it is the span end.
    span = container
    at = offset === 0 ? 0 : (container.textContent?.length ?? 0)
  }
  if (!span) return null
  const len = span.textContent?.length ?? 0
  return { span, at: Math.max(0, Math.min(at, len)) }
}

// English word list (word-list package, ~275k entries) used by the copy
// handler to decide whether a line-end hyphen is a soft word split or the
// hyphen of a genuine compound ("ro-bustly" merges, "well-known" doesn't).
let wordSet: Set<string> | null = null

/** Loads the word list once, lazily. A failed load resolves to an empty set,
    degrading the copy handler to plain lowercase heuristics. */
async function ensureWordSet(): Promise<void> {
  if (wordSet) return
  try {
    const res = await fetch(wordsUrl)
    const text = await res.text()
    wordSet = new Set(
      text
        .split('\n')
        .map((word) => word.trim())
        .filter(Boolean)
    )
  } catch {
    wordSet = new Set()
  }
}

/** True when the word is in the loaded English word list. */
function isWord(word: string): boolean {
  return wordSet !== null && wordSet.has(word.toLowerCase())
}

/** One visual line of selected text, rebuilt from pdf.js spans. */
interface CopyLine {
  pageBreakBefore: boolean
  hasBreakBefore: boolean
  spans: HTMLSpanElement[]
  top: number
  bottom: number
  text: string
}

/**
 * Rebuilds flowing text from the spans covered by the selection. The browser's
 * default copy emits one line per absolutely-positioned span; instead, spans
 * are regrouped into visual lines (kept in content order, so two-column
 * layouts stay in reading order), lines inside a paragraph join with a space,
 * paragraph breaks (the injected <br>s) and page breaks become newlines, and
 * hyphenated line ends ("ro-" / "bustly") re-join into whole words. Returns
 * null when the selection does not cover any PDF text layer.
 */
function buildSelectionText(sel: Selection, scroller: HTMLDivElement): string | null {
  const lines: CopyLine[] = []
  let pageBreakNext = false
  for (const layer of scroller.querySelectorAll<HTMLElement>('.textLayer')) {
    let current: CopyLine | null = null
    let added = false
    for (const node of layer.querySelectorAll('span')) {
      if (!(node instanceof HTMLSpanElement) || !sel.containsNode(node, true)) continue
      // Tagged page-number spans are layout furniture, not content.
      if (node.dataset.pageNumber === '1') continue
      const top = node.offsetTop
      const bottom = top + node.offsetHeight
      const sameLine =
        current !== null &&
        Math.min(bottom, current.bottom) - Math.max(top, current.top) >=
          0.5 * Math.min(node.offsetHeight, current.bottom - current.top)
      if (sameLine && current) {
        current.spans.push(node)
        current.top = Math.min(current.top, top)
        current.bottom = Math.max(current.bottom, bottom)
      } else {
        current = {
          pageBreakBefore: pageBreakNext,
          // Only the layer's own paragraph markers count — pdf.js appends an
          // untagged <br> at every end-of-line, which must NOT force a copy
          // newline (wrapped lines stay in one flowing paragraph).
          hasBreakBefore:
            node.previousElementSibling instanceof HTMLBRElement &&
            (node.previousElementSibling as HTMLElement).dataset.paraBreak === '1',
          spans: [node],
          top,
          bottom,
          text: ''
        }
        lines.push(current)
        pageBreakNext = false
        added = true
      }
    }
    if (added) pageBreakNext = true
  }
  if (lines.length === 0) return null

  // Clip spans that the selection only partially covers: the browser default
  // copies sub-span text, so must we — otherwise a few words beyond the
  // highlight leak into the clipboard.
  const clips = new Map<HTMLSpanElement, { start?: number; end?: number }>()
  const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null
  if (range) {
    const startAt = boundaryInSpan(range.startContainer, range.startOffset)
    if (startAt) clips.set(startAt.span, { start: startAt.at })
    const endAt = boundaryInSpan(range.endContainer, range.endOffset)
    if (endAt) {
      const existing = clips.get(endAt.span)
      clips.set(endAt.span, { start: existing?.start, end: endAt.at })
    }
  }

  // Assemble each line's text: spans in x order. A space goes between spans
  // when either run carries whitespace at the seam, or when the visual gap
  // (getBoundingClientRect — includes pdf.js's scale-x fitting) exceeds a
  // quarter of the average glyph width. Mid-word kerning splits join directly.
  for (const line of lines) {
    line.spans.sort((a, b) => a.offsetLeft - b.offsetLeft)
    let text = ''
    let prev: HTMLSpanElement | null = null
    let prevRight = 0
    for (const span of line.spans) {
      let raw = span.textContent ?? ''
      const clip = clips.get(span)
      if (clip) raw = raw.slice(clip.start ?? 0, clip.end ?? raw.length)
      if (!raw) continue
      const rect = span.getBoundingClientRect()
      if (text === '') {
        text = raw.replace(/^\s+/, '')
        prev = span
        prevRight = rect.right
        continue
      }
      if (!raw.trim()) {
        text = text.replace(/\s+$/, '') + ' '
        prev = span
        prevRight = rect.right
        continue
      }
      const right = text.replace(/\s+$/, '')
      const left = raw.replace(/^\s+/, '')
      const endsSpace = /\s$/.test(text)
      const rawStartsSpace = /^\s/.test(raw)
      const attach =
        /^[,.;:!?)\]}\u2019\u201d\x27\x22]/.test(left) ||
        /\([\u2018\u201c\x27\x22]$/.test(right) ||
        /[-\u2010]$/.test(right) ||
        (prev !== null && rect.left - prevRight <= (rect.width / Math.max(raw.length, 1)) * 0.25)
      text = right + (endsSpace || rawStartsSpace || !attach ? ' ' : '') + left
      prev = span
      prevRight = rect.right
    }
    line.text = text.replace(/ {2,}/g, ' ').trim()
  }

  // Join lines: paragraph breaks and page breaks become newlines; a hyphen at
  // a line end merges with a lowercase continuation into one word.
  let out = ''
  let prevText = ''
  let prevBreak = true
  for (const line of lines) {
    if (!line.text) continue
    if (out === '') {
      out = line.text
    } else if (/[-\u2010]$/.test(prevText) && !prevBreak && /^[a-zà-öø-ÿ]/.test(line.text)) {
      // Candidate soft hyphenation: the hyphen-removed form decides. If the
      // merged form is a dictionary word ("ro-bustly" → "robustly",
      // "ob-tain" → "obtain", "broad-cast" → "broadcast"), the hyphen was
      // a soft line break — drop it. Otherwise the hyphen belongs to the word:
      // keep it when the continuation itself is a word ("well-known",
      // "SoccerNet-calibration", "e-mail" — the list lacks technical terms
      // like "homography", so an unknown merged form with an unknown tail is
      // still treated as a soft split of one).
      const leftFrag = prevText
        .slice(prevText.lastIndexOf(' ') + 1)
        .replace(/[-\u2010]$/, '')
        .toLowerCase()
      const rightFrag = (line.text.match(/^[a-z\u00e0-\u00f6\u00f8-\u00ff]+/) ?? [
        ''
      ])[0].toLowerCase()
      const keepHyphen = !isWord(leftFrag + rightFrag) && isWord(rightFrag)
      if (keepHyphen) out += line.text
      else out = out.replace(/[-\u2010]$/, '') + line.text
    } else {
      out += (line.hasBreakBefore || line.pageBreakBefore ? '\n' : ' ') + line.text
    }
    prevText = line.text
    prevBreak = line.hasBreakBefore || line.pageBreakBefore
  }
  return out.trim() || null
}

interface Box {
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
function selectionStrips(rects: Box[], spaceSlack = 0.3): Box[] {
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
function splitOverlaps<T extends Box>(strips: T[]): void {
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

/** Highlight boxes for `range`'s client rects, relative to `origin`. */
function coveredBoxes(range: Range, origin: DOMRect): Box[] {
  const boxes: Box[] = []
  for (const rect of range.getClientRects()) {
    if (rect.width <= 0 || rect.height <= 0) continue
    boxes.push({
      left: rect.left - origin.left,
      right: rect.right - origin.left,
      top: rect.top - origin.top,
      bottom: rect.bottom - origin.top
    })
  }
  return boxes
}

/** Paints strips as positioned overlay divs on a page wrapper. */
function appendStrips(wrapper: HTMLElement, strips: Box[], className: string): void {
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

interface LinkInfo {
  url?: string
  dest?: unknown
  rect: number[]
}

/**
 * App-owned PDF view (Obsidian-style): continuously rendered pages fit to the
 * pane width — no built-in viewer chrome. Toolbar shows the current page and
 * zoom; ⌘/Ctrl +/−/0 and Ctrl/⌘ + mouse wheel (pinch) zoom the document.
 */
/** The page a selection starts on: the first page wrapper (in page order) the
 * selection touches, or null when it is outside the document. */
function selectedPage(sel: Selection, scroller: HTMLElement): number | null {
  if (sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  for (const wrapper of scroller.querySelectorAll<HTMLElement>('[data-page-wrapper]')) {
    if (!range.intersectsNode(wrapper)) continue
    const n = Number(wrapper.dataset.pageWrapper)
    return Number.isInteger(n) && n >= 1 ? n : null
  }
  return null
}

export function PdfViewer({
  vaultId,
  relPath,
  page,
  search,
  len
}: PdfViewerProps): React.JSX.Element {
  return (
    <div className="h-full w-full overflow-auto bg-neutral-200 dark:bg-neutral-900">
      <PdfBody
        key={relPath}
        vaultId={vaultId}
        relPath={relPath}
        page={page}
        search={search}
        len={len}
      />
    </div>
  )
}

function PdfBody({
  vaultId,
  relPath,
  page: targetPage,
  search: targetSearch,
  len: targetLen
}: {
  vaultId: string
  relPath: string
  page?: number
  search?: string
  len?: number
}): React.JSX.Element {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const pageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const firstPageRender = useRef(true)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [pageVisible, setPageVisible] = useState(false)
  const [pageDraft, setPageDraft] = useState<string | null>(null)
  const pageCancelRef = useRef(false)
  const [pillHovered, setPillHovered] = useState(false)
  const [editingPage, setEditingPage] = useState(false)
  const [zoom, setZoom] = useState<number | null>(null) // null = fit width
  const [error, setError] = useState<string | null>(null)
  const zoomRef = useRef(zoom) // latest zoom, read by the deferred bitmap renderer
  const pagesRenderRef = useRef<(() => void) | null>(null)
  const linkAnnotationsRef = useRef(new Map<number, LinkInfo[]>())
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [matchInfo, setMatchInfo] = useState({ total: 0, current: 0 })
  const searchOpenRef = useRef(false) // mirror for the global key handler
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchTokenRef = useRef(0) // cancels stale search scans
  const matchesRef = useRef<SearchMatch[]>([])
  const activeMatchRef = useRef(-1)
  const applySearchRef = useRef<() => void>(() => {})
  const paintSelectionRef = useRef<() => void>(() => {})
  const restoreSelectionRef = useRef<() => void>(() => {})
  /** The text selection as per-page raw offsets (see `textNodesOf`), kept so
   * it can be re-created after a text-layer rebuild. */
  const selectionPiecesRef = useRef<SearchPiece[]>([])
  /** True while a text layer is being rebuilt: its old nodes are gone, so the
   * browser's selection is collapsed until `restoreSelection` re-creates it. */
  const rebuildingRef = useRef(false)
  /** True from the start of a render pass (zoom/resize) until it settles:
   * layers are rebuilt one by one and the selection collapses in between. */
  const renderPassRef = useRef(false)
  /** A pointer button is down: the user may be dragging a selection, which
   * `restoreSelection` must never clobber. */
  const pointerDownRef = useRef(false)
  /** Scanned pages' text signatures, for the paint-time layer check. */
  const pageStatsRef = useRef(new Map<number, PageText>())
  /** Extracted page text per document (see `pageTextOf`). */
  const textCacheRef = useRef(new WeakMap<PDFDocumentProxy, Map<number, PageText>>())
  /** The tab's target page, read by the render pass to render that page first. */
  const targetPageRef = useRef<number | undefined>(undefined)
  const healAtRef = useRef(0)
  /** A citation's search key while its highlight is shown: re-applied after
   * text-layer rebuilds, dropped when the user opens the search bar or
   * presses on the document (see the scroller's pointerdown). */
  const silentHighlightRef = useRef('')
  const [backTarget, setBackTarget] = useState<{ page: number; forward: boolean } | null>(null)
  const [backShown, setBackShown] = useState(false) // inside the 3s window
  const [backHovered, setBackHovered] = useState(false)
  const backTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageRef = useRef(page) // latest tracked page, read at jump time

  const getLinkAnnotations = async (
    pdfPage: PDFPageProxy
  ): Promise<{ url?: string; dest?: unknown; rect: number[] }[]> => {
    const cached = linkAnnotationsRef.current.get(pdfPage.pageNumber)
    if (cached) return cached
    const annotations = await pdfPage.getAnnotations()
    const links = annotations
      .filter((a) => a.subtype === 'Link' && (a.url || a.dest) && Array.isArray(a.rect))
      .map((a) => ({
        url: typeof a.url === 'string' ? a.url : undefined,
        dest: a.dest as unknown,
        rect: (a.rect as number[]).map((v) => Number(v))
      }))
    linkAnnotationsRef.current.set(pdfPage.pageNumber, links)
    return links
  }

  const jumpToDest = async (dest: unknown): Promise<number | null> => {
    if (!doc) return null
    try {
      const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
      if (!Array.isArray(explicit) || explicit.length === 0) return null
      const pageIndex = (await doc.getPageIndex(explicit[0])) + 1
      const destPage = await doc.getPage(pageIndex)
      const vp = destPage.getViewport({ scale: 1 })
      // Explicit destinations are flat arrays: [pageRef, view, ...params] —
      // e.g. [ref, { name: 'XYZ' }, left, top, zoom] or [ref, { name: 'FitH' },
      // top]. View coordinates are in PDF user space (y from the page bottom).
      const view = explicit[1]
      const toTopDown = (userY: unknown): number =>
        Math.max(0, vp.height - (typeof userY === 'number' ? userY : vp.height))
      let yTopDown = 0
      if (view && typeof view === 'object' && 'name' in view) {
        if (view.name === 'XYZ') yTopDown = toTopDown(explicit[3])
        else if (view.name === 'FitH') yTopDown = toTopDown(explicit[2])
      } else if (Array.isArray(view)) {
        yTopDown = toTopDown(view[1])
      } else if (view && typeof view === 'object') {
        const v = view as { top?: number; y?: number }
        if (typeof v.top === 'number') yTopDown = toTopDown(v.top)
        else if (typeof v.y === 'number') yTopDown = toTopDown(v.y)
      }
      const scroller = scrollerRef.current
      const wrapper = scroller?.querySelector<HTMLDivElement>(`[data-page-wrapper="${pageIndex}"]`)
      if (!scroller || !wrapper) return null
      const yCss = (yTopDown / vp.height) * wrapper.offsetHeight
      const top =
        wrapper.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop +
        yCss -
        12
      scroller.scrollTop = Math.max(0, top)
      return pageIndex
    } catch {
      return null
    }
  }

  useEffect(() => {
    let cancelled = false
    let task: ReturnType<typeof pdfjsLib.getDocument> | null = null
    const run = async (): Promise<void> => {
      try {
        const res = await window.api.vault.readFile({ id: vaultId, relPath })
        if (cancelled) return
        if (!res.ok) {
          setError(res.error.message)
          return
        }
        // Copy the bytes: pdf.js takes ownership of (and detaches) the buffer.
        task = pdfjsLib.getDocument({ data: new Uint8Array(res.data) })
        const loaded = await task.promise
        if (cancelled) {
          void task.destroy()
          return
        }
        setDoc(loaded)
        setNumPages(loaded.numPages)
        setPage(1)
        void ensureWordSet() // prefetch the hyphenation dictionary
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load PDF')
      }
    }
    void run()
    return () => {
      cancelled = true
      if (task) void task.destroy()
    }
  }, [vaultId, relPath])

  // Bitmap renderer: draws pages at the current zoom/width into offscreen
  // buffers and swaps them in with one synchronous paint, so a canvas is
  // never left blank mid-render (this is what eliminates the flicker).
  useEffect(() => {
    // Read before the target-sync effect runs (effects fire in order), so
    // the pass that loads the document already knows the page to render first.
    targetPageRef.current = targetPage
    const scroller = scrollerRef.current
    if (!scroller || !doc) return
    let cancelled = false
    let renderTimer: ReturnType<typeof setTimeout> | undefined
    let raf = 0
    // Each `renderAll` call supersedes the previous run (a new zoom or resize
    // lands while pages are still being rendered); a stale run must stop
    // instead of racing the new one over the same text layers.
    let renderToken = 0
    const inFlight: RenderTask[] = []
    const inFlightText: Array<{ cancel?: () => void }> = []

    const cancelTextLayers = (): void => {
      for (const layer of inFlightText) layer.cancel?.()
      inFlightText.length = 0
    }

    const applySizes = (): void => {
      const base = Math.min(scroller.clientWidth - 48, BASE_MAX) // inner px-6 padding
      if (base <= 0) return
      const displayWidth = base * (zoomRef.current ?? 1)
      scroller.querySelectorAll<HTMLDivElement>('[data-page-wrapper]').forEach((wrapper) => {
        wrapper.style.width = `${displayWidth}px`
        rescaleTextLayer(wrapper, displayWidth)
      })
      // The highlight overlays live in page coordinates: re-measure them
      // against the rescaled layers, as the zoom effect does.
      if (searchOpenRef.current || silentHighlightRef.current !== '') applySearchRef.current()
      paintSelectionRef.current()
    }

    // Rebuilds the selectable text layer for a page at CSS-pixel scale.
    const buildTextLayer = async (
      container: HTMLDivElement,
      pdfPage: PDFPageProxy,
      viewport: PageViewport
    ): Promise<void> => {
      // The layer's nodes are about to be replaced, which collapses the text
      // selection; keep `paintSelection` from reading that as the user
      // clearing it until the layer is rebuilt and the selection restored.
      rebuildingRef.current = true
      try {
        container.replaceChildren()
        // A live rescale (rescaleTextLayer) leaves a CSS scale on the container
        // as a stopgap for the OLD spans; this layer is built at the new size,
        // so drop it first — the paint below measures the layer as displayed.
        container.style.transform = 'none'
        container.style.width = `${viewport.width}px`
        container.style.height = `${viewport.height}px`
        container.style.setProperty('--scale-factor', String(viewport.scale))
        container.style.setProperty('--total-scale-factor', String(viewport.scale))
        const layer = new pdfjsLib.TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container,
          viewport
        })
        inFlightText.push(layer)
        await layer.render()
        // Tag printed page numbers instead of removing them: the search
        // highlights map raw string offsets onto this DOM, so the layer's text
        // must stay in sync with what extractPageText searched. The copy
        // handler skips tagged spans.
        const bottomLimit = container.offsetHeight * 0.92
        const heightLimit = container.offsetHeight * 0.05
        container.querySelectorAll('span').forEach((span) => {
          const text = (span.textContent ?? '').trim()
          if (!text || !PAGE_NUMBER_RE.test(text)) return
          if (span.offsetHeight > heightLimit) return
          if (span.offsetTop + span.offsetHeight >= bottomLimit) span.dataset.pageNumber = '1'
        })
        // Paragraph-aware copying: insert an extra break at large vertical gaps
        // (paragraph / column boundaries). The document-level copy handler then
        // joins lines within a paragraph with spaces and keeps these breaks.
        const nodes = Array.from(container.querySelectorAll<HTMLElement>('span, br'))
        const lineTops: number[] = []
        let expectLineStart = true
        for (const node of nodes) {
          if (node instanceof HTMLBRElement) {
            expectLineStart = true
            continue
          }
          if (!expectLineStart) continue
          expectLineStart = false
          lineTops.push(node.offsetTop)
        }
        if (lineTops.length > 2) {
          const diffs: number[] = []
          for (let i = 1; i < lineTops.length; i++) {
            const gap = lineTops[i] - lineTops[i - 1]
            if (gap > 0 && gap < container.offsetHeight * 0.2) diffs.push(gap)
          }
          diffs.sort((a, b) => a - b)
          const pitch = diffs[Math.floor(diffs.length / 2)] || 0
          const boundaryGap = Math.max(pitch * 1.7, 8)
          let prevLineTop: number | null = null
          expectLineStart = true
          for (const node of nodes) {
            if (node instanceof HTMLBRElement) {
              expectLineStart = true
              continue
            }
            if (!expectLineStart) continue
            expectLineStart = false
            if (prevLineTop !== null && Math.abs(node.offsetTop - prevLineTop) > boundaryGap) {
              // Mark it: pdf.js itself appends <br>s at every end-of-line, and
              // the copy handler must only honor these paragraph markers.
              const br = document.createElement('br')
              br.dataset.paraBreak = '1'
              node.parentNode?.insertBefore(br, node)
            }
            prevLineTop = node.offsetTop
          }
        }
        if (searchOpenRef.current || silentHighlightRef.current !== '') applySearchRef.current()
      } finally {
        rebuildingRef.current = false
      }
      // Re-create the text selection on the rebuilt layer (like the search
      // highlights above, it is kept as offsets across the rebuild).
      restoreSelectionRef.current()
    }

    const renderAll = (): void => {
      const token = ++renderToken
      // Until this pass settles, text layers are rebuilt one by one, which
      // collapses the text selection along the way; paintSelection must not
      // read that as the user clearing it.
      renderPassRef.current = true
      for (const t of inFlight) t.cancel()
      inFlight.length = 0
      cancelTextLayers()
      const base = Math.min(scroller.clientWidth - 48, BASE_MAX) // inner px-6 padding
      if (base <= 0) {
        renderPassRef.current = false
        return
      }
      const displayWidth = base * (zoomRef.current ?? 1)
      // Keep the reading position roughly stable across zoom changes.
      const ratio = scroller.scrollHeight > 0 ? scroller.scrollTop / scroller.scrollHeight : 0
      const dpr = window.devicePixelRatio || 1

      const run = async (): Promise<void> => {
        const stale = (): boolean => cancelled || token !== renderToken
        try {
          // The cited page first when the viewer opened at a target, so its
          // highlight is painted before the rest of the document has rendered.
          const first = targetPageRef.current
          const order = Array.from({ length: doc.numPages }, (_, i) => i + 1)
          if (first !== undefined && first >= 1 && first <= order.length) {
            order.splice(order.indexOf(first), 1)
            order.unshift(first)
          }
          for (const n of order) {
            if (stale()) return
            try {
              const pdfPage = await doc.getPage(n)
              if (stale()) return
              const unit = pdfPage.getViewport({ scale: 1 })
              const viewport = pdfPage.getViewport({ scale: (displayWidth / unit.width) * dpr })
              const canvas = scroller.querySelector<HTMLCanvasElement>(`canvas[data-page="${n}"]`)
              const wrapper = canvas?.closest<HTMLDivElement>('[data-page-wrapper]')
              if (!canvas || !wrapper) continue
              // Render offscreen; the previously drawn bitmap stays visible
              // until the new one swaps in atomically.
              const off = document.createElement('canvas')
              off.width = viewport.width
              off.height = viewport.height
              const offCtx = off.getContext('2d')
              if (!offCtx) continue
              const task = pdfPage.render({ canvas: off, canvasContext: offCtx, viewport })
              inFlight.push(task)
              await task.promise
              if (stale()) return
              canvas.width = viewport.width
              canvas.height = viewport.height
              canvas.getContext('2d')?.drawImage(off, 0, 0)
              // Rebuild the selectable text layer at CSS-pixel scale (no dpr —
              // it is positioned vectorially, so no retina multiplier needed).
              const textDiv = wrapper.querySelector<HTMLDivElement>('.textLayer')
              if (textDiv) {
                const cssViewport = pdfPage.getViewport({ scale: displayWidth / unit.width })
                await buildTextLayer(textDiv, pdfPage, cssViewport)
                if (stale()) return
                textDiv.dataset.renderWidth = String(displayWidth)
                textDiv.style.transform = 'none'
              }
              // Link annotations from the PDF itself — clickable overlays for
              // citation/figure/section jumps and external URLs.
              const annotationDiv = wrapper.querySelector<HTMLDivElement>('.annotationLayer')
              if (annotationDiv && !annotationDiv.hasChildNodes()) {
                void (async () => {
                  const links = await getLinkAnnotations(pdfPage)
                  if (cancelled) return
                  const vp = pdfPage.getViewport({ scale: 1 })
                  for (const link of links) {
                    const [x0, y0, x1, y1] = link.rect
                    const div = document.createElement('div')
                    div.className = 'link-annotation'
                    div.title = link.url ?? 'Go to link target'
                    div.style.left = `${((x0 / vp.width) * 100).toFixed(2)}%`
                    div.style.top = `${(((vp.height - y1) / vp.height) * 100).toFixed(2)}%`
                    div.style.width = `${(((x1 - x0) / vp.width) * 100).toFixed(2)}%`
                    div.style.height = `${(((y1 - y0) / vp.height) * 100).toFixed(2)}%`
                    div.addEventListener('click', () => {
                      const selection = document.getSelection()
                      if (selection && !selection.isCollapsed) return
                      if (link.url) {
                        window.open(link.url, '_blank')
                        return
                      }
                      void jumpToDest(link.dest).then((target) => {
                        if (target !== null) recordJump(target)
                      })
                    })
                    annotationDiv.append(div)
                  }
                })()
              }
            } catch {
              // Render cancelled (tab switch / resize) — nothing to do.
            }
          }
          if (stale()) return
          // Text layers were rebuilt: re-apply the stored matches (their raw
          // offsets are unchanged; the paint-time layer check handles the new
          // DOM) — no re-scan. A live citation highlight keeps the view on its
          // match; otherwise keep the reading position roughly stable.
          if (silentHighlightRef.current !== '' && matchesRef.current.length > 0) {
            goToMatch(Math.max(0, activeMatchRef.current))
          } else {
            scroller.scrollTop = ratio * scroller.scrollHeight
          }
          if (searchOpenRef.current || silentHighlightRef.current !== '') applySearchRef.current()
        } finally {
          // A superseded run leaves the flag to its successor.
          if (!stale()) {
            renderPassRef.current = false
            // Settled: repaint — restores the overlays, or clears them if the
            // selection could not be re-created.
            paintSelectionRef.current()
          }
        }
      }
      void run()
    }

    const scheduleRender = (): void => {
      clearTimeout(renderTimer)
      renderTimer = setTimeout(() => {
        if (!cancelled) renderAll()
      }, 140)
    }

    // Expose the deferred re-render to the zoom effect.
    pagesRenderRef.current = renderAll
    renderAll()
    const observer = new ResizeObserver(() => {
      // Live CSS rescale while the pane is being dragged; crisp re-render
      // once the resizing settles.
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(applySizes)
      scheduleRender()
    })
    observer.observe(scroller)
    return () => {
      cancelled = true
      clearTimeout(renderTimer)
      cancelAnimationFrame(raf)
      observer.disconnect()
      for (const t of inFlight) t.cancel()
      cancelTextLayers()
      pagesRenderRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- helpers close over doc/refs; the effect intentionally re-runs on doc changes only
  }, [doc])

  // Track the page under the upper-middle of the viewport while scrolling.
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !doc) return
    let raf = 0
    const compute = (): void => {
      const rect = scroller.getBoundingClientRect()
      const focus = rect.top + rect.height / 3
      let current = 1
      const canvases = scroller.querySelectorAll<HTMLCanvasElement>('canvas[data-page]')
      canvases.forEach((canvas) => {
        if (canvas.getBoundingClientRect().top <= focus) {
          current = Number(canvas.dataset.page)
        }
      })
      setPage(current)
    }
    const onScroll = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(compute)
    }
    compute()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [doc])

  // Flash the page pill on page change.
  useEffect(() => {
    if (firstPageRender.current) {
      firstPageRender.current = false
      return
    }
    setPageVisible(true)
    if (pageTimerRef.current) clearTimeout(pageTimerRef.current)
    pageTimerRef.current = setTimeout(() => setPageVisible(false), 1800)
    return () => {
      if (pageTimerRef.current) clearTimeout(pageTimerRef.current)
    }
  }, [page])

  const clearSearchHighlights = useCallback((): void => {
    searchTokenRef.current += 1 // abort an in-flight scan before it repaints
    matchesRef.current = []
    activeMatchRef.current = -1
    setMatchInfo({ total: 0, current: 0 })
    scrollerRef.current?.querySelectorAll('.search-highlight').forEach((el) => el.remove())
  }, [])

  // Close (Esc / ×): hides the bar and clears all highlights.
  const closeSearch = useCallback((): void => {
    searchOpenRef.current = false
    clearSearchHighlights()
    setSearchOpen(false)
  }, [clearSearchHighlights])

  // Zoom + search shortcuts: ⌘/Ctrl +/−/0/F and Escape (the app menu has no
  // matching accelerators, so these reach the renderer and stay scoped to the
  // open PDF).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && searchOpenRef.current) {
        e.preventDefault()
        closeSearch()
        return
      }
      if (!(e.metaKey || e.ctrlKey)) return
      if (e.key === 'f') {
        e.preventDefault()
        // The user's search takes over from a citation's silent highlight.
        silentHighlightRef.current = ''
        searchOpenRef.current = true
        setSearchOpen(true)
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        setZoom((z) => zoomStepIn(z))
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        setZoom((z) => zoomStepOut(z))
      } else if (e.key === '0') {
        e.preventDefault()
        setZoom(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeSearch])

  // Ctrl/⌘ + mouse wheel (and trackpad pinch) zooms the document.
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      // Damped, proportional zoom: trackpads fire many small events per
      // gesture, so scale by deltaY (capped per event to keep momentum from
      // overshooting) instead of applying a fixed step.
      const delta = Math.max(-40, Math.min(40, e.deltaY))
      setZoom((z) => clampZoom((z ?? 1) * Math.exp(-delta * 0.004)))
    }
    scroller.addEventListener('wheel', onWheel, { passive: false })
    return () => scroller.removeEventListener('wheel', onWheel)
  }, [])

  // Zoom changes: keep zoomRef current for the deferred bitmap renderer,
  // rescale the page wrappers immediately (CSS width + text-layer transform —
  // instant, keeps text selectable and aligned), then schedule one crisp
  // bitmap re-render once the zoom gesture settles.
  useEffect(() => {
    zoomRef.current = zoom
    const scroller = scrollerRef.current
    if (!scroller || !doc) return
    const base = Math.min(scroller.clientWidth - 48, BASE_MAX) // inner px-6 padding
    if (base <= 0) return
    const displayWidth = base * (zoom ?? 1)
    scroller.querySelectorAll<HTMLDivElement>('[data-page-wrapper]').forEach((wrapper) => {
      wrapper.style.width = `${displayWidth}px`
      rescaleTextLayer(wrapper, displayWidth)
    })
    // The highlight overlays live in page coordinates; re-measure them against
    // the rescaled text layers until the crisp rebuild replaces them.
    if (searchOpenRef.current || silentHighlightRef.current !== '') applySearchRef.current()
    // The selection overlays live in page coordinates; re-measure them against
    // the rescaled text layer.
    paintSelectionRef.current()
    const timer = setTimeout(() => pagesRenderRef.current?.(), 140)
    return () => clearTimeout(timer)
  }, [zoom, doc])

  // Mirror search-open state for the key handler; focus the input on open.
  useEffect(() => {
    searchOpenRef.current = searchOpen
    if (searchOpen) {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
  }, [searchOpen])

  const searchQueryRef = useRef(searchQuery)

  useEffect(() => {
    pageRef.current = page
  }, [page])

  useEffect(() => {
    searchQueryRef.current = searchQuery
  }, [searchQuery])

  // Restart the 3-second visibility window of the back button.
  const showBackWindow = useCallback((): void => {
    setBackShown(true)
    if (backTimerRef.current) clearTimeout(backTimerRef.current)
    backTimerRef.current = setTimeout(() => setBackShown(false), 3000)
  }, [])

  // Flash the back button for 3 seconds after a page jump; hovering its
  // region keeps it visible afterwards (it re-appears on hover).
  const showBackButton = useCallback(
    (fromPage: number): void => {
      setBackTarget({ page: fromPage, forward: false })
      showBackWindow()
    },
    [showBackWindow]
  )

  // Record a jump: offer a way back to the pre-jump page, but only when the
  // jump actually changes pages.
  const recordJump = useCallback(
    (targetPage: number): void => {
      if (targetPage !== pageRef.current) showBackButton(pageRef.current)
    },
    [showBackButton]
  )

  useEffect(
    () => () => {
      if (backTimerRef.current) clearTimeout(backTimerRef.current)
    },
    []
  )

  // Maps the stored raw match ranges onto the built text-layer DOM (exact
  // DOM Ranges), then paints them as absolutely-positioned overlays —
  // pixel-accurate at the current zoom, and re-applied whenever zoom/rebuild
  // refreshes the text layers. Each match's boxes go through
  // `selectionStrips`: grouped into lines, a line's words fused across word
  // gaps (so the spaces of the passage are highlighted too), neighbouring
  // lines split at the midpoint so they abut into one continuous block —
  // never a gap between lines, never a double-painted band; a final pass
  // applies the same split across matches on adjacent lines. The active match
  // is appended last so it paints on top.
  const applySearchHighlights = useCallback((): void => {
    const scroller = scrollerRef.current
    scroller?.querySelectorAll('.search-highlight').forEach((el) => el.remove())
    if (!scroller || !matchesRef.current.length) return
    let needsRebuild = false
    const perWrapper = new Map<HTMLDivElement, Array<Box & { active: boolean }>>()
    for (let idx = 0; idx < matchesRef.current.length; idx++) {
      const match = matchesRef.current[idx]
      match.dom = []
      const active = idx === activeMatchRef.current
      for (const piece of match.pieces) {
        const wrapper = scroller.querySelector<HTMLDivElement>(
          `[data-page-wrapper="${piece.page}"]`
        )
        const layer = wrapper?.querySelector<HTMLElement>('.textLayer')
        const stats = pageStatsRef.current.get(piece.page)
        // Paint only layers verified consistent with the extraction (span
        // count + char length) — checked here, so a highlight goes up as soon
        // as its page's layer is built. Not built yet: nothing to do (the
        // layer's builder re-applies). Built but inconsistent: the layer
        // carries duplicated or partial text, so skip it and rebuild below.
        const aligned = layer && stats !== undefined ? layerIsAligned(layer, stats) : undefined
        if (aligned !== true || !wrapper || !layer) {
          if (aligned === false) needsRebuild = true
          continue
        }
        const wrapRect = wrapper.getBoundingClientRect()
        const boxes: Box[] = []
        for (const range of pieceRanges(layer, piece.start, piece.end)) {
          match.dom.push(range)
          boxes.push(...coveredBoxes(range, wrapRect))
        }
        // Half a line box of slack: wider than any word space (LaTeX's
        // Computer Modern space is a third of an em), narrower than a column
        // gutter — so the passage's words fuse, and only its words.
        const strips = perWrapper.get(wrapper) ?? []
        strips.push(...selectionStrips(boxes, 0.5).map((strip) => ({ ...strip, active })))
        perWrapper.set(wrapper, strips)
      }
    }
    for (const [wrapper, strips] of perWrapper) {
      splitOverlaps(strips)
      // The active match last, so it paints over its neighbours.
      appendStrips(
        wrapper,
        strips.filter((strip) => !strip.active),
        'search-highlight'
      )
      appendStrips(
        wrapper,
        strips.filter((strip) => strip.active),
        'search-highlight search-highlight-active'
      )
    }
    // Auto-heal: a layer inconsistent with the extraction carries duplicated
    // or partial text — rebuild and resync (debounced).
    if (needsRebuild) {
      const now = Date.now()
      if (now - healAtRef.current > 2000) {
        healAtRef.current = now
        pagesRenderRef.current?.()
      }
    }
  }, [])
  applySearchRef.current = applySearchHighlights

  // Scrolls to a match and marks it active. Index wraps in both directions.
  const goToMatch = useCallback(
    (idx: number): void => {
      const total = matchesRef.current.length
      if (!total) return
      const next = ((idx % total) + total) % total
      activeMatchRef.current = next
      setMatchInfo({ total, current: next + 1 })
      applySearchHighlights()
      const match = matchesRef.current[next]
      const scroller = scrollerRef.current
      if (!scroller) return
      const rect = match.dom[0]?.getBoundingClientRect()
      if (!rect) {
        // Layer not built yet — fall back to the page top.
        const wrapper = scroller.querySelector<HTMLDivElement>(
          `[data-page-wrapper="${match.pieces[0].page}"]`
        )
        if (wrapper) {
          scroller.scrollTop = Math.max(
            0,
            wrapper.getBoundingClientRect().top -
              scroller.getBoundingClientRect().top +
              scroller.scrollTop -
              12
          )
        }
        return
      }
      scroller.scrollTop = Math.max(
        0,
        rect.top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          scroller.clientHeight / 3
      )
    },
    [applySearchHighlights]
  )

  // Scans the given pages' normalized text for `needle` and returns the
  // matches as raw ranges — including hyphen-split words that straddle a page
  // boundary — or null when a newer search superseded this scan mid-flight.
  // `span` is how many normalized characters the passage covers from a match
  // (the needle's own length for a plain search): a longer span stretches the
  // match over the whole cited passage.
  const scan = useCallback(
    async (needle: string, span: number, pages: number[]): Promise<SearchMatch[] | null> => {
      if (!doc) return []
      const token = searchTokenRef.current
      const results: SearchMatch[] = []
      let prev: PageText | null = null
      for (const p of pages) {
        if (token !== searchTokenRef.current) return null
        let text: PageText
        try {
          text = await pageTextOf(textCacheRef.current, doc, p)
        } catch {
          prev = null // page unreadable — skip it (and any boundary chain)
          continue
        }
        if (token !== searchTokenRef.current) return null
        pageStatsRef.current.set(p, text)
        // Matches fully inside this page.
        let from = 0
        for (;;) {
          const at = text.norm.indexOf(needle, from)
          if (at === -1) break
          from = at + 1
          results.push({
            pieces: [
              {
                page: p,
                start: text.map[at],
                end:
                  span > needle.length
                    ? passageEnd(text, at, span)
                    : text.map[at + needle.length - 1] + 1
              }
            ],
            dom: []
          })
        }
        // Hyphen-split word crossing the previous page boundary: the needle's
        // head ends the previous page, its tail starts this one.
        if (prev && prev.raw.trimEnd().endsWith('-')) {
          // Only the last split point counts, and only when the previous page
          // visually ends with a hyphen and resumes with a lowercase letter
          // — otherwise coincidental head/tail pairs would be flagged.
          if (!/^[a-z\u00e0-\u00f6\u00f8-\u00ff]/.test(text.raw.trimStart())) {
            prev = text
            continue
          }
          for (let s = 1; s < needle.length; s++) {
            if (!prev.norm.endsWith(needle.slice(0, s))) continue
            if (!text.norm.startsWith(needle.slice(s))) continue
            const tail = needle.length - s
            results.push({
              pieces: [
                { page: prev.page, start: prev.map[prev.norm.length - s], end: prev.rawLen },
                {
                  page: p,
                  start: text.map[0],
                  end: span > needle.length ? passageEnd(text, 0, span - s) : text.map[tail - 1] + 1
                }
              ],
              dom: []
            })
            break // at most one cross-page match per boundary
          }
        }
        prev = text
      }
      return results
    },
    [doc]
  )

  // Searches the document for the query and shows the matches. `pages`
  // restricts the scan — a citation knows its page, so it pays one text
  // extraction instead of one per page — and `quoteLen` (a citation entry's
  // `len`) says how long the cited passage is, so the highlight covers all of
  // it where the key alone covers only its first words. For a citation an
  // empty result falls back to the whole document (the key may sit on the
  // next page) and then to shorter heads of the key, on the cited page only
  // (the quote may straddle a stream-order oddity — a footnote or an inline
  // formula interleaved between two of its lines): a few matched words beat
  // none, but a short phrase recurs across a document, so it must not lead
  // the view elsewhere; such a head is stretched to the key's length — the
  // same passage, whatever made the full key miss. Cached page text keeps
  // these retries to string searches.
  const runSearch = useCallback(
    async (rawQuery: string, pages?: number[], quoteLen?: number): Promise<void> => {
      const token = ++searchTokenRef.current
      matchesRef.current = []
      activeMatchRef.current = -1
      pageStatsRef.current.clear()
      const needle = normalizeForSearch(rawQuery).norm
      if (!doc || !needle) {
        applySearchHighlights()
        setMatchInfo({ total: 0, current: 0 })
        return
      }
      const span = Math.max(needle.length, quoteLen ?? 0)
      const everywhere = Array.from({ length: doc.numPages }, (_, i) => i + 1)
      let results = await scan(needle, span, pages ?? everywhere)
      if (results && results.length === 0 && pages !== undefined) {
        results = await scan(needle, span, everywhere)
        for (const head of [48, 32, 24]) {
          if (!results || results.length > 0 || needle.length <= head) break
          results = await scan(needle.slice(0, head), span, pages)
        }
      }
      if (!results || token !== searchTokenRef.current) return
      matchesRef.current = results
      applySearchHighlights()
      if (results.length) goToMatch(0)
      else setMatchInfo({ total: 0, current: 0 })
    },
    [doc, scan, goToMatch, applySearchHighlights]
  )

  // Live search: re-run (debounced) as the query changes.
  useEffect(() => {
    if (!searchOpen) return
    const timer = setTimeout(() => void runSearch(searchQuery), 250)
    return () => clearTimeout(timer)
  }, [searchQuery, searchOpen, runSearch])

  // Paragraph-aware copy: rebuild flowing text from the selected text-layer
  // spans (the browser default emits one line per span). Selections outside
  // the PDF text layers fall through to the default copy behavior.
  useEffect(() => {
    const onCopy = (e: ClipboardEvent): void => {
      const scroller = scrollerRef.current
      const sel = document.getSelection()
      if (!scroller || !sel || sel.isCollapsed || sel.rangeCount === 0) return
      const text = buildSelectionText(sel, scroller)
      if (text === null) return
      e.preventDefault()
      e.clipboardData?.setData('text/plain', text)
    }
    document.addEventListener('copy', onCopy)
    return () => document.removeEventListener('copy', onCopy)
  }, [])

  // Selection highlight. The browser paints a selection over each line's font
  // content box, which is taller than a PDF's line pitch — adjacent lines
  // overlap and the translucent colour doubles into darker bands. The native
  // paint is therefore hidden (`.textLayer ::selection`) and the selection is
  // drawn here as page overlays instead, from the same geometry the search
  // highlights use (`coveredBoxes` + `selectionStrips`): clipped per selected
  // text-layer span. Repainted on every selection change and after
  // zoom/rescale (the overlays live in page coordinates). The selection is
  // also recorded as per-page offsets (`selectionPiecesRef`) so it survives a
  // text-layer rebuild — see `restoreSelection`.
  const paintSelection = useCallback((): void => {
    // A rebuild replaces the selected nodes and the browser collapses the
    // selection meanwhile; that is not the user clearing it.
    if (rebuildingRef.current) return
    const scroller = scrollerRef.current
    if (!scroller) return
    const sel = document.getSelection()
    const range = sel !== null && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0) : null
    if (range === null && renderPassRef.current) {
      // Mid-render-pass collapse (a layer being rebuilt): keep the recorded
      // selection and the overlays until the pass restores it.
      return
    }
    const wrappers = scroller.querySelectorAll<HTMLDivElement>('[data-page-wrapper]')
    for (const wrapper of wrappers) {
      wrapper.querySelectorAll('.selection-highlight').forEach((el) => el.remove())
    }
    const pieces: SearchPiece[] = []
    if (range !== null) {
      for (const wrapper of wrappers) {
        const layer = wrapper.querySelector<HTMLElement>('.textLayer')
        // Only spans inside the text layers count, so a selection reaching
        // outside the PDF never paints onto it.
        if (!layer || !range.intersectsNode(layer)) continue
        const wrapRect = wrapper.getBoundingClientRect()
        const boxes: Box[] = []
        let pieceStart = Infinity
        let pieceEnd = -Infinity
        for (const { node, start: at } of textNodesOf(layer).nodes) {
          if (node.length === 0 || !range.intersectsNode(node)) continue
          const start = coveredStart(range, node)
          const end = coveredEnd(range, node)
          if (end <= start) continue
          const part = new Range()
          part.setStart(node, start)
          part.setEnd(node, end)
          boxes.push(...coveredBoxes(part, wrapRect))
          pieceStart = Math.min(pieceStart, at + start)
          pieceEnd = Math.max(pieceEnd, at + end)
        }
        if (pieceEnd > pieceStart) {
          pieces.push({
            page: Number(wrapper.dataset.pageWrapper),
            start: pieceStart,
            end: pieceEnd
          })
        }
        appendStrips(wrapper, selectionStrips(boxes), 'selection-highlight')
      }
    }
    selectionPiecesRef.current = pieces
  }, [])
  paintSelectionRef.current = paintSelection

  // After a text-layer rebuild (every zoom change ends in one) the DOM
  // selection is gone — its nodes were replaced. Re-create it from the stored
  // offsets, exactly like the search highlights are re-mapped, so both the
  // highlight and ⌘C keep working. The resulting selectionchange repaints.
  const restoreSelection = useCallback((): void => {
    const pieces = selectionPiecesRef.current
    const scroller = scrollerRef.current
    const sel = document.getSelection()
    if (pieces.length === 0 || !scroller || !sel) return
    // A drag in progress owns the selection; it is re-recorded when it ends.
    if (pointerDownRef.current) return
    // Otherwise always re-create it — even when it is not collapsed: after the
    // first of two selected pages is rebuilt, what remains is a half-destroyed
    // range from the new layer's start, not a selection worth keeping.
    const ranges: Range[] = []
    for (const piece of pieces) {
      const layer = scroller.querySelector(`[data-page-wrapper="${piece.page}"] .textLayer`)
      if (layer) ranges.push(...pieceRanges(layer, piece.start, piece.end))
    }
    if (ranges.length === 0) {
      selectionPiecesRef.current = []
      return
    }
    const first = ranges[0]
    const last = ranges[ranges.length - 1]
    sel.setBaseAndExtent(first.startContainer, first.startOffset, last.endContainer, last.endOffset)
  }, [])
  restoreSelectionRef.current = restoreSelection

  // Repaint the selection highlight on every selection change, throttled to
  // one paint per frame (selectionchange fires continuously during a drag).
  useEffect(() => {
    let raf = 0
    const schedule = (): void => {
      if (raf !== 0) return
      raf = requestAnimationFrame(() => {
        raf = 0
        paintSelectionRef.current()
      })
    }
    document.addEventListener('selectionchange', schedule)
    return () => {
      document.removeEventListener('selectionchange', schedule)
      if (raf !== 0) cancelAnimationFrame(raf)
    }
  }, [])

  // Track pointer drags, so a selection being made right now is never
  // clobbered by `restoreSelection`. A pointer interaction that ends with no
  // selection (a click) is a deliberate clear: forget the recorded selection
  // so a render pass in flight cannot resurrect it.
  useEffect(() => {
    const down = (): void => {
      pointerDownRef.current = true
    }
    const up = (): void => {
      pointerDownRef.current = false
      if (document.getSelection()?.isCollapsed) selectionPiecesRef.current = []
    }
    window.addEventListener('pointerdown', down)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointerdown', down)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [])

  // Report the text selection as a citable payload so the native context menu
  // can offer "Copy as citation" (main keeps it; see ipc.ts). Debounced:
  // selectionchange fires continuously during a drag. Only changes are sent.
  useEffect(() => {
    let timer: number | undefined
    let last: PdfCitationPayload | null | undefined
    const report = (): void => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const scroller = scrollerRef.current
        const sel = document.getSelection()
        let payload: PdfCitationPayload | null = null
        if (scroller && sel && !sel.isCollapsed && sel.rangeCount > 0) {
          const text = buildSelectionText(sel, scroller)
          const at = selectedPage(sel, scroller)
          if (text !== null && text.trim() !== '' && at !== null) {
            payload = { pdf: relPath, page: at, quote: text }
          }
        }
        if (payload?.page === last?.page && payload?.quote === last?.quote) return
        last = payload
        void window.api.app.setPdfCitation(payload)
      }, 150)
    }
    document.addEventListener('selectionchange', report)
    return () => {
      document.removeEventListener('selectionchange', report)
      window.clearTimeout(timer)
      void window.api.app.setPdfCitation(null)
    }
  }, [relPath])

  const jumpToPage = useCallback((n: number): void => {
    const scroller = scrollerRef.current
    const wrapper = scroller?.querySelector<HTMLDivElement>(`[data-page-wrapper="${n}"]`)
    if (!scroller || !wrapper) return
    const top =
      wrapper.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop -
      12
    scroller.scrollTop = Math.max(0, top)
  }, [])

  // A citation (or a restored session) targets a page — and, for a citation,
  // a passage: scroll there once the document's page wrappers exist, and run
  // the passage's search key as a search without opening the bar, so the
  // existing highlight overlays light the passage up and the view scrolls to
  // it. Re-run whenever the target changes.
  useEffect(() => {
    silentHighlightRef.current = targetSearch ?? ''
    targetPageRef.current = targetPage
    if (doc === null) return
    if (targetPage !== undefined) jumpToPage(targetPage)
    if (silentHighlightRef.current !== '') {
      // Only the cited page is scanned; the search falls back to the whole
      // document when the key is not found there.
      void runSearch(
        silentHighlightRef.current,
        targetPage !== undefined ? [targetPage] : undefined,
        targetLen
      )
    }
  }, [targetPage, targetSearch, targetLen, doc, jumpToPage, runSearch])

  const commitPageEdit = (): void => {
    if (pageCancelRef.current) {
      pageCancelRef.current = false
    } else {
      const parsed = parseInt(pageDraft ?? '', 10)
      if (!Number.isNaN(parsed)) {
        const target = Math.min(numPages, Math.max(1, parsed))
        recordJump(target)
        jumpToPage(target)
      }
    }
    setEditingPage(false)
    setPageDraft(null)
  }

  const pillShown = pageVisible || pillHovered || editingPage

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="relative flex h-10 shrink-0 items-center border-b border-line bg-surface px-2">
        <div className="absolute left-1/2 flex -translate-x-1/2 items-center gap-0.5">
          <button
            type="button"
            className={btnIcon}
            title="Zoom out (⌘−)"
            onClick={() => setZoom((z) => zoomStepOut(z))}
          >
            <MinusIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="min-w-14 rounded-md px-2 py-1 text-center text-xs font-medium text-ink-soft transition-colors hover:bg-surface-raised hover:text-ink"
            title="Reset zoom (⌘0)"
            onClick={() => setZoom(null)}
          >
            {zoomLabel(zoom)}
          </button>
          <button
            type="button"
            className={btnIcon}
            title="Zoom in (⌘+)"
            onClick={() => setZoom((z) => zoomStepIn(z))}
          >
            <PlusIcon className="h-4 w-4" />
          </button>
        </div>
        <button
          type="button"
          className={`${btnIcon} absolute right-2`}
          title="Search in PDF (⌘F)"
          onClick={() => {
            // The user's search takes over from a citation's silent highlight.
            silentHighlightRef.current = ''
            searchOpenRef.current = true
            setSearchOpen(true)
          }}
        >
          <SearchIcon className="h-4 w-4" />
        </button>
      </div>
      {searchOpen && (
        <div className="absolute right-3 top-12 z-20 flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1.5 shadow-lg">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            placeholder="Search in PDF"
            spellCheck={false}
            className="w-44 bg-transparent text-sm text-ink outline-none placeholder:text-ink-soft"
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                goToMatch(activeMatchRef.current + (event.shiftKey ? -1 : 1))
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeSearch()
              }
            }}
          />
          <span className="min-w-16 whitespace-nowrap text-center text-xs tabular-nums text-ink-soft">
            {searchQuery
              ? matchInfo.total > 0
                ? `${matchInfo.current}/${matchInfo.total}`
                : 'No matches'
              : ''}
          </span>
          <button
            type="button"
            className={btnIcon}
            title="Previous match (Shift+Enter)"
            onClick={() => goToMatch(activeMatchRef.current - 1)}
          >
            <ChevronUpIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={btnIcon}
            title="Next match (Enter)"
            onClick={() => goToMatch(activeMatchRef.current + 1)}
          >
            <ChevronDownIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={btnIcon}
            title="Close search (Esc)"
            onClick={closeSearch}
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
      )}
      <div
        ref={scrollerRef}
        className="min-h-0 flex-1 overflow-auto"
        onPointerDown={() => {
          // Any press on the document — a click, a drag to select text, a
          // right-click — retires the citation's silent highlight: the user
          // has taken over. (The search bar's own highlights stay; closing
          // the bar clears them.)
          if (silentHighlightRef.current === '') return
          silentHighlightRef.current = ''
          clearSearchHighlights()
        }}
      >
        {error ? (
          <div className="flex h-full items-center justify-center px-8 text-sm text-ink-soft">
            Unable to load this PDF — {error}
          </div>
        ) : doc ? (
          <div className="mx-auto flex w-fit min-w-full flex-col items-center gap-5 px-6 py-6">
            {Array.from({ length: numPages }, (_, i) => (
              <div
                key={i + 1}
                data-page-wrapper={i + 1}
                className="relative overflow-hidden rounded-md bg-white shadow-lg"
              >
                <canvas data-page={i + 1} className="block w-full" />
                <div className="annotationLayer" />
                <div data-text-layer={i + 1} className="textLayer" />
              </div>
            ))}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-ink-soft">
            Loading…
          </div>
        )}
      </div>
      <div
        className={`absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full bg-neutral-800/85 px-3.5 py-1.5 text-xs font-medium tabular-nums text-white shadow-lg transition-opacity duration-300 ${
          pillShown ? 'opacity-100' : 'opacity-0'
        }`}
        style={{ pointerEvents: pillShown ? 'auto' : 'none' }}
        onMouseEnter={() => setPillHovered(true)}
        onMouseLeave={() => setPillHovered(false)}
      >
        {editingPage ? (
          <>
            <input
              autoFocus
              type="text"
              inputMode="numeric"
              className="w-10 rounded-md border border-white/40 bg-transparent px-1 py-0.5 text-center text-xs text-white outline-none"
              value={pageDraft ?? ''}
              onChange={(event) => setPageDraft(event.target.value.replace(/[^0-9]/g, ''))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitPageEdit()
                else if (event.key === 'Escape') {
                  pageCancelRef.current = true
                  commitPageEdit()
                }
              }}
            />
            <span> / {numPages}</span>
          </>
        ) : (
          <>
            <button
              type="button"
              title="Jump to page"
              className="cursor-pointer bg-transparent"
              onClick={() => {
                setPageDraft(String(page))
                setEditingPage(true)
              }}
            >
              {page}
            </button>
            <span> / {numPages}</span>
          </>
        )}
      </div>
      {backTarget !== null && (
        <button
          type="button"
          className={`absolute bottom-4 left-4 z-10 rounded-md bg-neutral-800/85 px-3.5 py-1.5 text-xs font-medium tabular-nums text-white shadow-lg transition-opacity duration-300 ${
            backShown || backHovered ? 'opacity-100' : 'opacity-0'
          }`}
          onMouseEnter={() => setBackHovered(true)}
          onMouseLeave={() => setBackHovered(false)}
          onClick={() => {
            const from = pageRef.current
            jumpToPage(backTarget.page)
            // Flip the pair: the page being left becomes the next target,
            // so the button keeps toggling between origin and destination.
            setBackTarget({ page: from, forward: !backTarget.forward })
            showBackWindow()
          }}
        >
          {backTarget.forward ? `Back to p.${backTarget.page} >` : `< Back to p.${backTarget.page}`}
        </button>
      )}
    </div>
  )
}
