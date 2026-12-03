/**
 * Text color, background highlight and superscript/subscript persistence for
 * the note body, plus the citation nodes' round trip.
 *
 * BlockNote's markdown serializer is lossy for these: plain markdown has no
 * syntax for colors or scripts, and inline content nodes come out as nothing,
 * so `blocksToMarkdownLossy` silently drops them. This module keeps them
 * across save/load with a conversion on each side of BlockNote's own parser
 * and serializer, in syntax Obsidian understands.
 *
 * Save (`blockToMarkdown`): in a deep copy of the block, every such text run
 * is wrapped in a printable sentinel, `⟦b:yellow⟧text⟦/⟧` (b = background,
 * t = text color, s = superscript, u = subscript; nested runs nest), and
 * citation nodes become `⟦c:n⟧` / `⟦r:n⟧`. The serializer passes the
 * sentinels through untouched in every block type (paragraphs, headings,
 * lists, quotes, table cells, nested children), so the markdown output is
 * then rewritten, innermost pair first:
 *   - yellow background     → `==text==` (Obsidian's native highlight)
 *   - any other background  → `<span style="background-color: red;">text</span>`
 *   - text color            → `<span style="color: red;">text</span>`
 *   - superscript/subscript → `<sup>text</sup>` / `<sub>text</sub>`
 *   - citation `n`          → `[^n]`, a reference entry's label → `[^n]:`
 *   - an inline equation    → `$x$`, its LaTeX hex-encoded in the sentinel so
 *                             the serializer's markdown escaping cannot
 *                             touch it (a `\frac` must stay a `\frac`)
 * The palette keys double as CSS color keywords, which keeps the file readable
 * and lets Obsidian render the spans. Blocks without any of these skip the
 * copy and go straight to BlockNote's serializer.
 *
 * Load (`parseMarkdownWithColors`): before `tryParseMarkdownToBlocks`,
 * `==text==` and `<mark>` are rewritten to the same `<span style>` HTML
 * (BlockNote's HTML parser maps those color names back onto the
 * `backgroundColor` / `textColor` styles), a `[^n]` reference and a line's
 * leading `[^n]:` become the markers the citation inline contents parse, an
 * inline `$x$` becomes the inline equation's marker, and `<sup>`/`<sub>` are
 * parsed by the script styles themselves (ScriptStyles.ts); hex/rgb colors
 * from other tools are normalized to palette keys afterwards so the toolbar
 * reflects them and the dark theme palette applies.
 */

import {
  CITATION_DEF_PREFIX_RE,
  CITATION_REF_RE,
  citationHtml,
  referenceLabelHtml
} from './citation'
import { INLINE_MATH_RE, inlineMathHtml, inlineMathLatex } from './MathBlock'

/** The slice of the editor the conversions need. `blocksToMarkdownLossy` takes
 * `never[]` because BlockNote declares it as an arrow property (strict
 * parameter checking): every concrete block type is assignable to that, so any
 * `BlockNoteEditor` schema satisfies this interface. The serializer is
 * synchronous in BlockNote 0.57 but was a Promise in earlier versions; accept
 * either. */
export interface MarkdownEditor {
  tryParseMarkdownToBlocks(markdown: string): unknown[]
  blocksToMarkdownLossy(blocks: never[]): string | Promise<string>
}

/** Schema-agnostic inline item / block shapes (same as CalloutBlock's). */
interface LooseInlineItem {
  type: string
  text?: string
  styles?: Record<string, unknown>
  [key: string]: unknown
}

export interface LooseColorBlock {
  type: string
  content?: unknown
  children?: unknown
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Save: sentinels through BlockNote's serializer
// ---------------------------------------------------------------------------

// Mathematical white square brackets: printable, not markdown-special and
// never produced by the converter's escaping, unlike control characters
// (which it strips).
const OPEN = '\u27e6'
const CLOSE = '\u27e7'
/** One colored run, innermost first (a run with both colors nests). */
const COLOR_RUN_RE = /\u27e6([bt]):([^\u27e7]*)\u27e7([^\u27e6\u27e7]*)\u27e6\/\u27e7/g
/** Any sentinel left over after expansion (a block the converter rewrote). */
const LEFTOVER_RE = /\u27e6(?:[btcr]:[^\u27e7]*|[su])?\u27e7/g
/** A citation node's sentinel (see `withColorSentinels`) → `[^n]`. */
const CITATION_SENTINEL_RE = /\u27e6c:(\d+)\u27e7/g
/** A reference entry's label node sentinel → the `[^n]:` it is written as. */
const REFERENCE_LABEL_SENTINEL_RE = /\u27e6r:(\d+)\u27e7/g
/** A superscript (`s`) or subscript (`u`) run's sentinel → `<sup>`/`<sub>`. */
const SCRIPT_SENTINEL_RE = /\u27e6([su])\u27e7([^\u27e6\u27e7]*)\u27e6\/\u27e7/g
/** An inline equation's sentinel (see `withColorSentinels`) → `$x$`. The
 * LaTeX travels as hex, which the markdown serializer leaves alone. */
const INLINE_MATH_SENTINEL_RE = /\u27e6m:([0-9a-f]*)\u27e7/g

/** An `inlineMath` inline node's LaTeX (`$x$`, see MathBlock.tsx), or null. */
function inlineMathSource(item: LooseInlineItem): string | null {
  if (item.type !== 'inlineMath') return null
  const latex = (item.props as Record<string, unknown> | undefined)?.['latex']
  return typeof latex === 'string' ? latex : ''
}

function toHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

function fromHex(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return new TextDecoder().decode(bytes)
}

function isColor(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value !== 'default'
}

/** Visit every inline item of a block tree: a block's own content, items nested
 * inside other items (a link wraps its text), table cells (arrays, or
 * `tableCell` objects with their own `content`) and nested child blocks.
 * `replace` swaps the visited item in its parent array (the deep copy the
 * callers serialize). */
function forEachInlineItem(
  block: LooseColorBlock,
  fn: (item: LooseInlineItem, replace: (next: LooseInlineItem) => void) => void
): void {
  const visit = (item: LooseInlineItem, replace: (next: LooseInlineItem) => void): void => {
    fn(item, replace)
    if (Array.isArray(item.content)) {
      const nested = item.content as LooseInlineItem[]
      nested.forEach((child, index) => visit(child, (next) => (nested[index] = next)))
    }
  }
  const content = block.content as
    LooseInlineItem[] | { rows?: { cells?: unknown[] }[] } | undefined
  if (Array.isArray(content)) {
    content.forEach((item, index) => visit(item, (next) => (content[index] = next)))
  } else if (content !== null && typeof content === 'object' && Array.isArray(content.rows)) {
    for (const row of content.rows) {
      for (const cell of row.cells ?? []) {
        if (Array.isArray(cell)) {
          const items = cell as LooseInlineItem[]
          items.forEach((item, index) => visit(item, (next) => (items[index] = next)))
        } else if (cell !== null && typeof cell === 'object') {
          visit(cell as LooseInlineItem, () => {})
        }
      }
    }
  }
  if (Array.isArray(block.children)) {
    for (const child of block.children as LooseColorBlock[]) forEachInlineItem(child, fn)
  }
}

/** A `citation` inline node's number (`[^n]`, see citation.ts), or null. */
function citationId(item: LooseInlineItem): string | null {
  if (item.type !== 'citation') return null
  const id = (item.props as Record<string, unknown> | undefined)?.['id']
  return typeof id === 'string' && /^\d+$/.test(id) ? id : null
}

/** A `referenceLabel` inline node's number (a definition line's `[^n]:`), or null. */
function referenceLabelId(item: LooseInlineItem): string | null {
  if (item.type !== 'referenceLabel') return null
  const id = (item.props as Record<string, unknown> | undefined)?.['id']
  return typeof id === 'string' && /^\d+$/.test(id) ? id : null
}

/** True when the block carries anything the lossy serializer would drop: a
 * colored run, a citation node, a reference entry's label node, an inline
 * equation or a superscript/subscript run. */
function hasColorRun(block: LooseColorBlock): boolean {
  let found = false
  forEachInlineItem(block, (item) => {
    if (found) return
    if (
      citationId(item) !== null ||
      referenceLabelId(item) !== null ||
      inlineMathSource(item) !== null
    ) {
      found = true
      return
    }
    if (item.type !== 'text') return
    const styles = item.styles ?? {}
    if (isColor(styles.textColor) || isColor(styles.backgroundColor)) found = true
    if (hasScriptStyle(styles)) found = true
  })
  return found
}

/** Whether a style set carries the superscript or subscript style. */
function hasScriptStyle(styles: Record<string, unknown>): boolean {
  return styles['superscript'] === true || styles['subscript'] === true
}

/** Deep copy with every colored run wrapped in sentinels, every citation
 * node turned into a `⟦c:n⟧` sentinel and every reference label node into a
 * `⟦r:n⟧` one. Returns null when a run already contains a bracket of the
 * sentinel alphabet (user text), so the plain lossy path is used instead of
 * corrupting the text. */
function withColorSentinels(block: LooseColorBlock): LooseColorBlock | null {
  const copy = JSON.parse(JSON.stringify(block)) as LooseColorBlock
  let conflict = false
  forEachInlineItem(copy, (item, replace) => {
    const citation = citationId(item)
    if (citation !== null) {
      replace({ type: 'text', text: `${OPEN}c:${citation}${CLOSE}`, styles: {} })
      return
    }
    const label = referenceLabelId(item)
    if (label !== null) {
      replace({ type: 'text', text: `${OPEN}r:${label}${CLOSE}`, styles: {} })
      return
    }
    const math = inlineMathSource(item)
    if (math !== null) {
      replace({ type: 'text', text: `${OPEN}m:${toHex(math)}${CLOSE}`, styles: {} })
      return
    }
    if (item.type !== 'text' || typeof item.text !== 'string') return
    if (item.text.includes(OPEN) || item.text.includes(CLOSE)) {
      conflict = true
      return
    }
    if (item.text === '') return
    const styles = item.styles ?? {}
    const background = isColor(styles.backgroundColor) ? styles.backgroundColor : null
    const text = isColor(styles.textColor) ? styles.textColor : null
    // A colored run (innermost), then a superscript, then a subscript around
    // it — expansion resolves each pair from the inside out.
    if (background === null && text === null && !hasScriptStyle(styles)) return
    let marked = item.text
    if (background !== null) marked = `${OPEN}b:${background}${CLOSE}${marked}${OPEN}/${CLOSE}`
    if (text !== null) marked = `${OPEN}t:${text}${CLOSE}${marked}${OPEN}/${CLOSE}`
    if (styles['superscript'] === true) marked = `${OPEN}s${CLOSE}${marked}${OPEN}/${CLOSE}`
    if (styles['subscript'] === true) marked = `${OPEN}u${CLOSE}${marked}${OPEN}/${CLOSE}`
    item.text = marked
  })
  return conflict ? null : copy
}

/** Values that may be injected into a `style` attribute. */
const SAFE_COLOR_RE = /^(?:[A-Za-z]+|#[0-9a-fA-F]{3,8}|rgba?\([\d\s,.%]+\))$/

function colorSpan(property: 'color' | 'background-color', value: string, text: string): string {
  return SAFE_COLOR_RE.test(value) ? `<span style="${property}: ${value}">${text}</span>` : text
}

/** Rewrite every sentinel pair. Loops so a nested run (text color over a
 * background, a superscript over either) resolves from the inside out; then
 * drops any leftovers. */
function expandColorSentinels(markdown: string): string {
  let out = markdown
  for (let pass = 0; pass < 5; pass += 1) {
    const next = out
      .replace(COLOR_RUN_RE, (_match, kind: string, value: string, text: string) => {
        if (kind === 'b') {
          // Obsidian's highlight needs the content to hug the delimiters; runs
          // with edge whitespace use the span form instead.
          if (value === 'yellow' && text.trim() === text) return `==${text}==`
          return colorSpan('background-color', value, text)
        }
        return colorSpan('color', value, text)
      })
      .replace(SCRIPT_SENTINEL_RE, (_match, kind: string, text: string) =>
        kind === 's' ? `<sup>${text}</sup>` : `<sub>${text}</sub>`
      )
    if (next === out) break
    out = next
  }
  return (
    out
      .replace(CITATION_SENTINEL_RE, '[^$1]')
      .replace(REFERENCE_LABEL_SENTINEL_RE, '[^$1]:')
      // `$x$`; a `$` inside the LaTeX is escaped so it survives the reload.
      // An empty equation (nothing in the file) simply goes away.
      .replace(INLINE_MATH_SENTINEL_RE, (_match, hex: string) =>
        hex === '' ? '' : `$${fromHex(hex).replace(/\$/g, '\\$')}$`
      )
      .replace(LEFTOVER_RE, '')
  )
}

/** One block as markdown, with colored runs kept (see the module doc). */
export async function blockToMarkdown(editor: MarkdownEditor, block: unknown): Promise<string> {
  const serialize = (candidate: unknown): string | Promise<string> =>
    editor.blocksToMarkdownLossy([candidate as never])
  if (!hasColorRun(block as LooseColorBlock)) return serialize(block)
  const marked = withColorSentinels(block as LooseColorBlock)
  if (marked === null) return serialize(block)
  return expandColorSentinels(await serialize(marked))
}

// ---------------------------------------------------------------------------
// Load: `==highlight==` / `<mark>` → colored spans, colors → palette keys
// ---------------------------------------------------------------------------

const HIGHLIGHT_OPEN = '<span style="background-color: yellow">'
const FENCE_RE = /^\s*```/
/** An inline code span: a backtick run, then anything up to the same run. */
const CODE_SPAN_SPLIT_RE = /(`+)(?:(?!\1)[\s\S])*?\1(?!`)/g
/** `==text==`: delimiters hug the text and don't touch `=`, a Latin word or a
 * `/` (URLs), so `a == b` and query strings stay literal while CJK text, which
 * has no spaces, still highlights. */
const HIGHLIGHT_RE = /(?<![=A-Za-z0-9/])==(\S(?:[\s\S]*?\S)?)==(?![=A-Za-z0-9])/g

function expandHighlightPart(part: string): string {
  return (
    part
      // Inline math first, so a `==` inside an equation is never read as a
      // highlight delimiter.
      .replace(INLINE_MATH_RE, (_match, source: string) => inlineMathHtml(inlineMathLatex(source)))
      .replace(/<mark(?:\s[^>]*)?>/gi, HIGHLIGHT_OPEN)
      .replace(/<\/mark\s*>/gi, '</span>')
      .replace(HIGHLIGHT_RE, `${HIGHLIGHT_OPEN}$1</span>`)
      // A citation reference `[^n]` (not a definition line) → the marker the
      // citation inline content parses.
      .replace(CITATION_REF_RE, (_match, id: string) => citationHtml(id))
  )
}

/** Rewrite Obsidian highlights to colored spans outside fenced code blocks and
 * inline code spans (which must keep their literal `==`). A definition line's
 * leading `[^n]:` — recognized at the line start only, so a `[^n]:` inside a
 * code span or mid-line stays literal — becomes the reference label marker
 * (shown as `[n]`, written back as `[^n]:`). An inline `$x$` becomes the
 * inline equation's marker; in code it stays a literal `$`. */
export function expandHighlightSyntax(markdown: string): string {
  let inFence = false
  return markdown
    .split('\n')
    .map((line) => {
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      const def = CITATION_DEF_PREFIX_RE.exec(line)
      const head = def === null ? '' : `${def[1]}${referenceLabelHtml(def[2])}`
      const rest = def === null ? line : line.slice(def[0].length)
      // split keeps the code spans (one capture group) at odd indices.
      return (
        head +
        rest
          .split(CODE_SPAN_SPLIT_RE)
          .map((part, index) => (index % 2 === 1 ? part : expandHighlightPart(part)))
          .join('')
      )
    })
    .join('\n')
}

/** BlockNote's highlight palette, light and dark theme, by palette key. The
 * keys are the style values stored on runs and all are CSS color keywords. */
const PALETTE: Record<string, [string, string]> = {
  gray: ['#9b9a97', '#ebeced'],
  brown: ['#64473a', '#e9e5e3'],
  red: ['#e03e3e', '#fbe4e4'],
  orange: ['#d9730d', '#f6e9d9'],
  yellow: ['#dfab01', '#fbf3db'],
  green: ['#4d6461', '#ddedea'],
  blue: ['#0b6e99', '#ddebf1'],
  purple: ['#6940a5', '#eae4f2'],
  pink: ['#ad1a72', '#f4dfeb']
}
const PALETTE_DARK: Record<string, [string, string]> = {
  gray: ['#bebdb8', '#9b9a97'],
  brown: ['#8e6552', '#64473a'],
  red: ['#ec4040', '#be3434'],
  orange: ['#e3790d', '#b7600a'],
  yellow: ['#dfab01', '#b58b00'],
  green: ['#6b8b87', '#4d6461'],
  blue: ['#0e87bc', '#0b6e99'],
  purple: ['#8552d7', '#6940a5'],
  pink: ['#da208f', '#ad1a72']
}

function hexToRgbTriplet(hex: string): string {
  const channel = (at: number): number => parseInt(hex.slice(at, at + 2), 16)
  return `${channel(1)},${channel(3)},${channel(5)}`
}

/** `r,g,b` → palette key (any theme's shade of the key). */
const RGB_TO_KEY: Record<string, string> = {}
for (const palette of [PALETTE, PALETTE_DARK]) {
  for (const [key, colors] of Object.entries(palette)) {
    for (const hex of colors) RGB_TO_KEY[hexToRgbTriplet(hex)] = key
  }
}

/** A CSS color as `r,g,b`, or null when it is not a hex/rgb color. */
function cssColorToRgb(value: string): string | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value)
  if (hex !== null) {
    const full =
      hex[1].length === 3
        ? hex[1]
            .split('')
            .map((c) => c + c)
            .join('')
        : hex[1]
    return hexToRgbTriplet(`#${full}`)
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})/.exec(value)
  if (rgb !== null) return `${Number(rgb[1])},${Number(rgb[2])},${Number(rgb[3])}`
  return null
}

/** The palette key for a style value, or null when it is none / unknown. */
function paletteKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized in PALETTE) return normalized
  const rgb = cssColorToRgb(normalized)
  return rgb === null ? null : (RGB_TO_KEY[rgb] ?? null)
}

/** In place: map hex/rgb color values on parsed runs to their palette keys. */
function normalizeColorKeys(blocks: LooseColorBlock[]): void {
  for (const block of blocks) {
    forEachInlineItem(block, (item) => {
      if (item.type !== 'text' || item.styles === undefined) return
      for (const style of ['textColor', 'backgroundColor'] as const) {
        const key = paletteKey(item.styles[style])
        if (key !== null) item.styles[style] = key
      }
    })
  }
}

/** Markdown → blocks with Obsidian highlights and colored spans kept. */
export function parseMarkdownWithColors(
  editor: MarkdownEditor,
  markdown: string
): LooseColorBlock[] {
  const blocks = editor.tryParseMarkdownToBlocks(
    expandHighlightSyntax(markdown)
  ) as LooseColorBlock[]
  normalizeColorKeys(blocks)
  return blocks
}
