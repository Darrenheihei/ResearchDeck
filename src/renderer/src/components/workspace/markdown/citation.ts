import type { PdfCitationPayload } from '@shared/types'
import { decodeCitationHtml } from '@shared/citation'
import type { BodyEditor } from './CalloutBlock'
import { normalizeForSearch } from '../pdfText'

/**
 * Citations in a note body, in Obsidian's footnote dialect.
 *
 * Inline, a citation is a footnote reference `[^n]`, rendered by the editor as
 * a superscript (see `CitationInline.tsx`) and by Obsidian as a footnote
 * marker. Its definition lives under a `## References` heading at the end of
 * the note, one per line:
 *
 *     [^n]: [[paper.pdf#page=3]] — "the cited passage"
 *
 * Obsidian renders those lines as the footnotes themselves; the wiki link is
 * the way back to the exact page. In this editor the definitions are plain
 * paragraphs (the pre-parser leaves `[^n]:` alone on purpose), so they
 * round-trip as text.
 */

/** An inline citation reference `[^n]`. A definition line (`[^n]: …`) is not one. */
export const CITATION_REF_RE = /\[\^(\d+)\](?!:)/g
/** A definition line under `References`. */
export const CITATION_DEF_RE = /^\[\^(\d+)\]:[ \t]*(.*)$/

/** The marker the pre-parser emits in place of `[^n]`; `CitationInlineSpec`
 * parses it back into the inline node. */
export function citationHtml(id: string): string {
  return `<span data-rd-citation="${id}"></span>`
}

/** A definition line's leading `[^n]:` (the label of a reference entry). */
export const CITATION_DEF_PREFIX_RE = /^(\s*)\[\^(\d+)\]:/
/** The marker the pre-parser emits for that label; `ReferenceLabelSpec`
 * parses it back into the inline node. */
export function referenceLabelHtml(id: string): string {
  return `<span data-rd-reference="${id}"></span>`
}

/** Where a citation definition points: a vault file, an optional page, and
 * the passage to highlight there — a short search key of the quote, plus the
 * quote's length in normalized characters (`len`; see `entryHref`), so the
 * viewer highlights the whole passage where the key alone covers only its
 * first words. Absent in older entries, which highlight the key's length. */
export interface CitationTarget {
  ref: string
  page?: number
  search?: string
  len?: number
}

/** `[[paper.pdf#page=3]]` / `[[paper.pdf#page=3|alias]]` / `[[paper.pdf]]` → target
 * (the format of entries created before the compact label). */
export function parseWikiLink(text: string): CitationTarget | null {
  const match = /\[\[([^\]|#]+)(?:#page=(\d+))?[^\]]*\]\]/.exec(text)
  if (match === null) return null
  return linkTarget(match[1].trim(), match[2])
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** A link destination with a hash of `&`-separated parameters — the PDF open
 * parameters this app writes (`papers/paper.pdf#page=3&search=words&len=412`),
 * with `+` or `%20` for spaces — → target. */
export function parseLinkTarget(href: string): CitationTarget | null {
  const match = /^([^#]+)(?:#(.*))?$/.exec(href.trim())
  if (match === null) return null
  let page: string | undefined
  let search: string | undefined
  let len: number | undefined
  for (const param of (match[2] ?? '').split('&')) {
    const at = param.indexOf('=')
    if (at === -1) continue
    const key = param.slice(0, at)
    const value = decodePart(param.slice(at + 1).replace(/\+/g, ' '))
    if (key === 'page') page = value
    else if (key === 'search' && value !== '') search = value
    else if (key === 'len' && /^\d{1,6}$/.test(value)) len = Number(value)
  }
  return linkTarget(decodePart(match[1]), page, search, len)
}

function linkTarget(
  ref: string,
  page: string | undefined,
  search?: string,
  len?: number
): CitationTarget | null {
  if (ref === '') return null
  const n = page === undefined ? Number.NaN : Number(page)
  return {
    ref,
    ...(Number.isInteger(n) && n >= 1 ? { page: n } : {}),
    ...(search === undefined ? {} : { search }),
    // The length only extends a key; on its own it means nothing.
    ...(len !== undefined && search !== undefined && len > 0 ? { len } : {})
  }
}

/** How a PDF is named in a reference entry: its file name without `.pdf`. */
export function pdfLabel(pdf: string): string {
  const base = pdf.split('/').pop() ?? pdf
  return base.replace(/\.pdf$/i, '')
}

/** The passage as a search key for the link: its first words (at most 80
 * characters, cut at a word boundary), so the link stays short while the
 * search — whitespace- and hyphen-tolerant — still finds the passage. */
export function searchKey(quote: string): string {
  const flat = quote.replace(/\s+/g, ' ').trim()
  if (flat.length <= 80) return flat
  const cut = flat.slice(0, 80)
  const space = cut.lastIndexOf(' ')
  return space > 40 ? cut.slice(0, space) : cut
}

/** The link destination of an entry: the vault-relative path (spaces
 * percent-encoded, as Markdown links require) with the page anchor, the
 * passage's search key and — when the quote is longer than the key — its
 * length in normalized characters (`len`): the PDF open parameters, so the
 * way back to the exact passage survives in the file, and the viewer can
 * highlight the whole passage where the key alone covers its first words. */
function entryHref(pdf: string, page: number, quote: string): string {
  const key = searchKey(quote)
  const len = normalizeForSearch(quote).norm.length
  const extra = key === '' || len <= normalizeForSearch(key).norm.length ? '' : `&len=${len}`
  return `${pdf.replace(/ /g, '%20')}#page=${page}${key === '' ? '' : `&search=${encodeURIComponent(key)}`}${extra}`
}

/** The label of a reference entry as inline content: the `[^n]:` node (shown
 * as `[n]`, written back as `[^n]:`) and the space after it. */
export function referenceLabelContent(n: number): Array<Record<string, unknown>> {
  return [
    { type: 'referenceLabel', props: { id: String(n) } },
    { type: 'text', text: ' ' }
  ]
}

/** A PDF passage's entry as a link: the short label, pointing at the page and
 * the passage. */
function pdfEntryLink(payload: PdfCitationPayload): Record<string, unknown> {
  return {
    type: 'link',
    href: entryHref(payload.pdf, payload.page, payload.quote),
    content: [{ type: 'text', text: `${pdfLabel(payload.pdf)}, p.${payload.page}` }]
  }
}

/**
 * The inline content of a reference entry: the `[^n]:` label — the
 * `referenceLabel` inline node, shown as `[n]` and written back as `[^n]:` —
 * then a space and a link whose text is the short label, so the entry reads
 * "[1] smith2023, p.4" in the editor, "[^1]: [smith2023, p.4](…)" in the file
 * and as a footnote in Obsidian:
 *
 *     [^1]: [smith2023, p.4](papers/smith2023.pdf#page=4&search=Deep%20models&len=412)
 */
export function referenceEntryContent(
  n: number,
  payload: PdfCitationPayload
): Array<Record<string, unknown>> {
  return [...referenceLabelContent(n), pdfEntryLink(payload)]
}

/** The definition line for citation `n` in the file. */
function pdfEntryMarkdown(payload: PdfCitationPayload): string {
  const href = entryHref(payload.pdf, payload.page, payload.quote)
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
  return `[${pdfLabel(payload.pdf)}, p.${payload.page}](${href})`
}

/** The definition line for citation `n`, as it is written in the file. */
export function referenceEntryMarkdown(n: number, payload: PdfCitationPayload): string {
  return `[^${n}]: ${pdfEntryMarkdown(payload)}`
}

// ---------------------------------------------------------------------------
// "Paste as citation": the clipboard as a reference entry
// ---------------------------------------------------------------------------

/** What the clipboard holds for "Paste as citation": a PDF passage ("Copy as
 * citation"), a link (an anchor copied from a browser, or a bare URL), or
 * plain text. */
export type ClipboardCitation =
  | { kind: 'pdf'; payload: PdfCitationPayload }
  | { kind: 'link'; label: string; href: string }
  | { kind: 'text'; text: string }

const BARE_URL_RE = /^https?:\/\/\S+$/i

/** The clipboard's `text/html` and `text/plain` flavors → what to cite, or
 * null when there is nothing to cite. */
export function citationFromClipboard(html: string, text: string): ClipboardCitation | null {
  const payload = decodeCitationHtml(html)
  if (payload !== null) return { kind: 'pdf', payload }
  const anchor = firstAnchor(html)
  if (anchor !== null && BARE_URL_RE.test(anchor.href)) {
    return {
      kind: 'link',
      label: anchor.label === '' ? linkLabel(anchor.href) : anchor.label,
      href: anchor.href
    }
  }
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return null
  if (BARE_URL_RE.test(flat)) return { kind: 'link', label: linkLabel(flat), href: flat }
  return { kind: 'text', text: flat }
}

/** The first link of a copied HTML fragment (a link copied from a browser
 * carries its anchor), or null. */
function firstAnchor(html: string): { href: string; label: string } | null {
  if (html === '' || !/<a[\s>]/i.test(html)) return null
  const a = new DOMParser().parseFromString(html, 'text/html').querySelector('a[href]')
  if (a === null) return null
  return {
    href: a.getAttribute('href') ?? '',
    label: (a.textContent ?? '').replace(/\s+/g, ' ').trim()
  }
}

/** A URL's own label — host and path without the scheme — shortened at a path
 * boundary so the entry stays readable. */
function linkLabel(url: string): string {
  try {
    const u = new URL(url)
    const label = u.pathname === '/' ? u.host : `${u.host}${u.pathname}`
    if (label.length <= 72) return label
    const cut = label.slice(0, 72)
    const slash = cut.lastIndexOf('/')
    return `${slash > 24 ? cut.slice(0, slash) : cut}…`
  } catch {
    return url.length > 72 ? `${url.slice(0, 71)}…` : url
  }
}

/** Backslash-escape what a copied text would otherwise be read as in markdown. */
function escapeMarkdownText(text: string): string {
  return text.replace(/([\\[\]`*_<>~])/g, '\\$1')
}

/** A link's href as a markdown destination: encoded where a space or
 * parenthesis would end the destination early. */
function markdownHref(href: string): string {
  return href.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29')
}

/** A clipboard citation's entry after its `[^n]:` label: as inline content for
 * the editor, and as markdown for the file. */
export function clipboardCitationContent(
  source: ClipboardCitation
): Array<Record<string, unknown>> {
  switch (source.kind) {
    case 'pdf':
      return [pdfEntryLink(source.payload)]
    case 'link':
      return [{ type: 'link', href: source.href, content: [{ type: 'text', text: source.label }] }]
    default:
      return [{ type: 'text', text: source.text }]
  }
}

export function clipboardCitationMarkdown(source: ClipboardCitation): string {
  switch (source.kind) {
    case 'pdf':
      return pdfEntryMarkdown(source.payload)
    case 'link':
      return `[${escapeMarkdownText(source.label)}](${markdownHref(source.href)})`
    default:
      return escapeMarkdownText(source.text)
  }
}

/** The definition carried by a line of text, if it is one. `hrefs` are the
 * destinations of links on the line (the entry's link target). */
export function parseReferenceEntry(
  text: string,
  hrefs: string[] = []
): { n: number; target: CitationTarget | null; line: string } | null {
  const match = CITATION_DEF_RE.exec(text.trim())
  if (match === null) return null
  const target = hrefs.map(parseLinkTarget).find((t) => t !== null) ?? parseWikiLink(match[2])
  return { n: Number(match[1]), target, line: match[2] }
}

// ---------------------------------------------------------------------------
// Document scans (schema-agnostic block shapes, as in CalloutBlock/colorMarks)
// ---------------------------------------------------------------------------

interface LooseInline {
  type: string
  text?: string
  props?: Record<string, unknown>
  content?: unknown
  [key: string]: unknown
}

interface LooseBlock {
  id?: string
  type: string
  content?: unknown
  children?: unknown
  props?: Record<string, unknown>
  [key: string]: unknown
}

/** The slice of an editor the read-only scans need: its document. */
export interface ReadOnlyEditor {
  document: unknown
}

/** The slice of an editor that moving the caret needs: BlockNote's
 * `setTextCursorPosition`/`focus` and its ProseMirror view. The editor the
 * inline content specs receive satisfies it. */
export interface CaretEditor extends ReadOnlyEditor {
  setTextCursorPosition(targetBlock: string, placement?: 'start' | 'end'): void
  focus(): void
  readonly prosemirrorView: { dom: HTMLElement }
}

/** Every block of the document, children included, top-down. */
function allBlocks(editor: ReadOnlyEditor): LooseBlock[] {
  const out: LooseBlock[] = []
  const walk = (blocks: LooseBlock[]): void => {
    for (const block of blocks) {
      out.push(block)
      if (Array.isArray(block.children)) walk(block.children as LooseBlock[])
    }
  }
  walk(editor.document as unknown as LooseBlock[])
  return out
}

/** Every inline item of a block (own content, nested items, table cells). */
function inlineItems(block: LooseBlock): LooseInline[] {
  const out: LooseInline[] = []
  const visit = (item: LooseInline): void => {
    out.push(item)
    if (Array.isArray(item.content)) {
      for (const nested of item.content as LooseInline[]) visit(nested)
    }
  }
  const content = block.content as LooseInline[] | { rows?: { cells?: unknown[] }[] } | undefined
  if (Array.isArray(content)) {
    for (const item of content) visit(item)
  } else if (content !== null && typeof content === 'object' && Array.isArray(content.rows)) {
    for (const row of content.rows) {
      for (const cell of row.cells ?? []) {
        if (Array.isArray(cell)) for (const item of cell as LooseInline[]) visit(item)
      }
    }
  }
  return out
}

/** The text an inline item stands for in the file: text as is, a
 * `referenceLabel` node (a definition line's `[^n]:`, shown as `[n]`) as the
 * `[^n]:` it is written as, anything else as nothing — so the definition
 * scans see the file's text whichever form the editor holds. */
function inlineText(item: LooseInline): string {
  if (item.type === 'text') return item.text ?? ''
  const label = referenceLabelId(item)
  return label === null ? '' : `[^${label}]:`
}

/** A `referenceLabel` inline node's number (a definition line's `[^n]:`), or null. */
function referenceLabelId(item: LooseInline): string | null {
  if (item.type !== 'referenceLabel') return null
  const id = (item.props as Record<string, unknown> | undefined)?.['id']
  return typeof id === 'string' && /^\d+$/.test(id) ? id : null
}

/** The text of a block's own inline content. */
function blockText(block: LooseBlock): string {
  return inlineItems(block).map(inlineText).join('')
}

/** The highest citation number in use — inline markers and definition lines. */
export function maxCitationNumber(editor: ReadOnlyEditor): number {
  let max = 0
  for (const block of allBlocks(editor)) {
    for (const item of inlineItems(block)) {
      if (item.type === 'citation') {
        const n = Number((item.props as Record<string, unknown> | undefined)?.['id'])
        if (Number.isFinite(n)) max = Math.max(max, n)
      } else if (item.type === 'referenceLabel') {
        const label = referenceLabelId(item)
        if (label !== null) max = Math.max(max, Number(label))
      } else if (item.type === 'text' && typeof item.text === 'string') {
        const def = CITATION_DEF_RE.exec(item.text.trim())
        if (def !== null) max = Math.max(max, Number(def[1]))
      }
    }
  }
  return max
}

/** The definition line of citation `id`, or null when the note has none. The
 * target comes from a link on the line (current entries), else from a
 * `[[…]]` wiki link (older entries). `blockId` is the entry's block, for
 * jumping to it. */
export function referenceLineFor(
  editor: ReadOnlyEditor,
  id: string
): { target: CitationTarget | null; line: string; blockId: string | null } | null {
  const wanted = `[^${id}]:`
  for (const block of allBlocks(editor)) {
    const text = blockText(block).trim()
    if (!text.startsWith(wanted)) continue
    const hrefs = inlineItems(block)
      .filter((item) => item.type === 'link' && typeof item.href === 'string')
      .map((item) => item.href as string)
    const entry = parseReferenceEntry(text, hrefs)
    // The line starts with `[^n]:`, so this always parses.
    if (entry === null) continue
    return { ...entry, blockId: typeof block.id === 'string' ? block.id : null }
  }
  return null
}

const FLASH_CLASS = 'rd-ref-flash'
const FLASH_MS = 1600

/** Highlight an entry block for a moment after a jump to it (the animation
 * is `rd-ref-flash` in main.css). The class goes away once the animation has
 * played, so jumping again flashes again. */
function flashReferenceEntry(el: HTMLElement): void {
  el.classList.remove(FLASH_CLASS)
  // A style flush in between, or re-adding the class would not restart it.
  void el.offsetWidth
  el.classList.add(FLASH_CLASS)
  window.setTimeout(() => el.classList.remove(FLASH_CLASS), FLASH_MS)
}

/** Jump to the definition line of citation `id` — for an entry with nothing
 * to open (plain text): scroll it into view, flash it, and put the caret at
 * its end. Returns false when the note has no entry for `id`. */
export function focusReferenceEntry(editor: CaretEditor, id: string): boolean {
  const entry = referenceLineFor(editor, id)
  if (entry === null || entry.blockId === null) return false
  editor.setTextCursorPosition(entry.blockId, 'end')
  editor.focus()
  const el = editor.prosemirrorView.dom.querySelector<HTMLElement>(
    `.bn-block-outer[data-id="${entry.blockId}"]`
  )
  if (el !== null) {
    el.scrollIntoView({ block: 'center' })
    flashReferenceEntry(el)
  }
  return true
}

/** How often each citation number is cited inline (definition lines don't count). */
export function citedCounts(editor: ReadOnlyEditor): Map<string, number> {
  const counts = new Map<string, number>()
  for (const block of allBlocks(editor)) {
    for (const item of inlineItems(block)) {
      if (item.type !== 'citation') continue
      const id = (item.props as Record<string, unknown> | undefined)?.['id']
      if (typeof id !== 'string') continue
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return counts
}

/** Remove the `[^id]:` definition lines of a citation. */
export function removeReferenceEntries(editor: BodyEditor, id: string): void {
  const prefix = `[^${id}]:`
  const ids = allBlocks(editor)
    .filter((block) => blockText(block).trim().startsWith(prefix))
    .map((block) => block.id)
    .filter((blockId): blockId is string => typeof blockId === 'string')
  if (ids.length > 0) editor.removeBlocks(ids)
}

/** Apply `fn` to every inline item of a (cloned) block content in place — own
 * items, items nested in other items, table cells. Returns whether `fn`
 * changed anything. */
function rewriteInlineItems(content: unknown, fn: (item: LooseInline) => boolean): boolean {
  let changed = false
  const visit = (item: LooseInline): void => {
    if (fn(item)) changed = true
    if (Array.isArray(item.content)) {
      for (const nested of item.content as LooseInline[]) visit(nested)
    }
  }
  const table = content as { rows?: { cells?: unknown[] }[] } | null
  if (Array.isArray(content)) {
    for (const item of content as LooseInline[]) visit(item)
  } else if (table !== null && typeof table === 'object' && Array.isArray(table.rows)) {
    for (const row of table.rows) {
      for (const cell of row.cells ?? []) {
        if (Array.isArray(cell)) for (const item of cell as LooseInline[]) visit(item)
        else if (cell !== null && typeof cell === 'object') visit(cell as LooseInline)
      }
    }
  }
  return changed
}

/** Renumber inline citation markers according to `mapping` (old id → new id). */
function renumberInlineCitations(editor: BodyEditor, mapping: Map<string, string>): void {
  for (const block of allBlocks(editor)) {
    if (typeof block.id !== 'string' || block.content === undefined) continue
    const content: unknown = JSON.parse(JSON.stringify(block.content))
    const changed = rewriteInlineItems(content, (item) => {
      if (item.type !== 'citation') return false
      const next = mapping.get(String((item.props as Record<string, unknown> | undefined)?.['id']))
      if (next === undefined) return false
      ;(item.props as Record<string, unknown>)['id'] = next
      return true
    })
    if (changed) editor.updateBlock(block.id, { content } as never)
  }
}

/** Renumber definition lines according to `mapping`: the `referenceLabel`
 * node current entries start with, or the literal `[^old]:` of entries held
 * as plain text. */
function renumberReferenceEntries(editor: BodyEditor, mapping: Map<string, string>): void {
  for (const block of allBlocks(editor)) {
    if (typeof block.id !== 'string' || !Array.isArray(block.content)) continue
    const content: LooseInline[] = JSON.parse(JSON.stringify(block.content))
    let changed = false
    for (const item of content) {
      const label = referenceLabelId(item)
      if (label !== null) {
        const next = mapping.get(label)
        if (next === undefined) break
        ;(item.props as Record<string, unknown>)['id'] = next
        changed = true
        break
      }
      if (item.type !== 'text' || typeof item.text !== 'string') continue
      const match = /^(\s*)\[\^(\d+)\]:/.exec(item.text)
      if (match === null) continue
      const next = mapping.get(match[2])
      if (next === undefined) break
      item.text = item.text.replace(/^(\s*)\[\^\d+\]:/, `$1[^${next}]:`)
      changed = true
      break
    }
    if (changed) editor.updateBlock(block.id, { content } as never)
  }
}

/**
 * Keep the reference list in step with the text. A number that was cited
 * before and is no longer cited anywhere has its definition lines removed (a
 * number still cited elsewhere keeps its entry). The remaining numbers are
 * then compacted to `1..k` in their existing order — deleting `[1]` turns
 * `[2]` into `[1]`, markers and definition alike. Returns the new counts for
 * the caller to keep as "previous". The edits fire `onChange` again, so the
 * caller must guard against re-entry.
 */
export function syncCitations(
  editor: BodyEditor,
  previous: Map<string, number>
): Map<string, number> {
  const current = citedCounts(editor)
  for (const [id, count] of previous) {
    if (count > 0 && (current.get(id) ?? 0) === 0) removeReferenceEntries(editor, id)
  }
  const ids = [...current.keys()].sort((a, b) => Number(a) - Number(b))
  const mapping = new Map<string, string>()
  ids.forEach((id, index) => {
    if (id !== String(index + 1)) mapping.set(id, String(index + 1))
  })
  if (mapping.size === 0) return current
  // Ascending, so an entry renamed to a number never collides with one that
  // is still to be renamed from it.
  renumberInlineCitations(editor, mapping)
  renumberReferenceEntries(editor, mapping)
  return citedCounts(editor)
}

/** The index of the last `## References` heading in a document, or -1. */
function referencesHeadingIndex(doc: LooseBlock[]): number {
  let index = -1
  for (let i = 0; i < doc.length; i++) {
    const block = doc[i]
    if (
      block.type === 'heading' &&
      block.props?.['level'] === 2 &&
      blockText(block).trim().toLowerCase() === 'references'
    ) {
      index = i
    }
  }
  return index
}

/** Put a reference entry under `## References` — the section is created at
 * the end of the note when missing, otherwise the entry is appended to it
 * (after its last block, before the next heading of any level). `content`
 * is the entry's own inline content, label included. */
function insertReferenceEntry(editor: BodyEditor, content: Array<Record<string, unknown>>): void {
  const entry = { type: 'paragraph' as const, content: content as never }
  const doc = editor.document as unknown as LooseBlock[]
  const sectionStart = referencesHeadingIndex(doc)
  if (sectionStart !== -1) {
    let end = sectionStart
    for (let i = sectionStart + 1; i < doc.length; i += 1) {
      if (doc[i].type === 'heading') break
      end = i
    }
    editor.insertBlocks([entry], doc[end].id as string, 'after')
    return
  }
  const heading = { type: 'heading' as const, props: { level: 2 }, content: 'References' }
  const last = doc[doc.length - 1]
  // BlockNote documents always have a block; the guard is for an unmounted editor.
  if (last === undefined) editor.replaceBlocks(editor.document, [heading, entry])
  else editor.insertBlocks([heading, entry], last.id as string, 'after')
}

/**
 * Paste a citation at the caret (next free number): a `[^n]` marker inline and
 * its definition under `## References` (see `insertReferenceEntry`). Returns
 * `n`. The clipboard editor paste and the context menu's "Paste as citation"
 * both land here — the right-click sets the caret before the menu opens.
 */
export function insertCitationContent(editor: BodyEditor, source: ClipboardCitation): number {
  const n = maxCitationNumber(editor) + 1
  editor.focus()
  editor.insertInlineContent([{ type: 'citation', props: { id: String(n) } }])
  insertReferenceEntry(editor, [...referenceLabelContent(n), ...clipboardCitationContent(source)])
  return n
}

export function insertCitation(editor: BodyEditor, payload: PdfCitationPayload): number {
  return insertCitationContent(editor, { kind: 'pdf', payload })
}

/**
 * Append a citation to the note without a caret ("Paste as citation" on an
 * open note): a `[^n]` marker as its own paragraph at the end of the body —
 * before `## References` when the note has the section — and the entry under
 * the section. The marker makes the number cited, so the reference list keeps
 * the entry (see `syncCitations`). Returns `n`.
 */
export function appendCitation(editor: BodyEditor, source: ClipboardCitation): number {
  const n = maxCitationNumber(editor) + 1
  const doc = editor.document as unknown as LooseBlock[]
  const sectionStart = referencesHeadingIndex(doc)
  const marker = {
    type: 'paragraph' as const,
    content: [{ type: 'citation', props: { id: String(n) } }] as never
  }
  if (sectionStart !== -1) {
    editor.insertBlocks([marker], doc[sectionStart].id as string, 'before')
  } else {
    const last = doc[doc.length - 1]
    if (last === undefined) editor.replaceBlocks(editor.document, [marker])
    else editor.insertBlocks([marker], last.id as string, 'after')
  }
  insertReferenceEntry(editor, [...referenceLabelContent(n), ...clipboardCitationContent(source)])
  return n
}

/** The highest citation number in a note's markdown — markers and entries. */
export function maxCitationNumberInMarkdown(markdown: string): number {
  let max = 0
  for (const match of markdown.matchAll(/\[\^(\d+)\]/g)) max = Math.max(max, Number(match[1]))
  return max
}

const HEADING_LINE_RE = /^#{1,6}\s/
const REFERENCES_LINE_RE = /^##\s+References\s*$/i

/**
 * "Paste as citation" onto a note that is not open, in the file: the marker
 * paragraph and the entry written into the markdown — the entry under the
 * last `## References` heading (created at the end when missing), the marker
 * paragraph right before that heading, or at the end of the body when there
 * is none. Returns the new markdown and the number.
 */
export function appendCitationMarkdown(
  markdown: string,
  source: ClipboardCitation
): { markdown: string; n: number } {
  const n = maxCitationNumberInMarkdown(markdown) + 1
  const entry = `[^${n}]: ${clipboardCitationMarkdown(source)}`
  const lines = markdown.split('\n')
  let heading = -1
  for (let i = 0; i < lines.length; i++) {
    if (REFERENCES_LINE_RE.test(lines[i])) heading = i
  }
  if (heading === -1) {
    const body = markdown.replace(/\s+$/, '')
    return {
      n,
      markdown: `${body === '' ? '' : `${body}\n\n`}[^${n}]\n\n## References\n\n${entry}\n`
    }
  }
  // The section ends at the next heading of any level, or at the end; the
  // entry goes after its last non-blank line, the marker paragraph right
  // before the heading — separated from the body by a blank line.
  let end = lines.length
  for (let i = heading + 1; i < lines.length; i++) {
    if (HEADING_LINE_RE.test(lines[i])) {
      end = i
      break
    }
  }
  let last = heading
  for (let i = heading + 1; i < end; i++) {
    if (lines[i].trim() !== '') last = i
  }
  const gapBefore = heading > 0 && lines[heading - 1].trim() !== '' ? [''] : []
  const out = [
    ...lines.slice(0, heading),
    ...gapBefore,
    `[^${n}]`,
    '',
    ...lines.slice(heading, last + 1),
    '',
    entry,
    ...lines.slice(last + 1)
  ]
  return { n, markdown: out.join('\n') }
}
