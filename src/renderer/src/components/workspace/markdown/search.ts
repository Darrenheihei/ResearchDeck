import type { BodyEditor } from './CalloutBlock'

/**
 * Finding text in a note: where the matches are in the editor document, and
 * how they are shown.
 *
 * The matches are computed on the ProseMirror document (`findMatches`) and
 * painted over the editor's text with the CSS Custom Highlight API
 * (`paintSearchHighlights`; the colours are `::highlight` rules in main.css,
 * the PDF search's yellow and orange). Nothing is inserted into the DOM, so
 * nothing can end up in the saved file and no ProseMirror plugin is needed.
 */

/** A match: a range of the editor document, in ProseMirror positions. */
export interface SearchMatch {
  pos: number
  end: number
}

const MATCH_HIGHLIGHT = 'rd-search-match'
const ACTIVE_HIGHLIGHT = 'rd-search-match-active'

/** One character folded for case-insensitive comparison. Folding character by
 * character keeps positions exact (a whole-string `toLowerCase()` can change
 * a string's length). */
function fold(ch: string): string {
  return ch.toLowerCase()
}

/** Every occurrence of `query` in the note's text, in reading order:
 * case-insensitive, and never across two blocks or an inline atom (a citation
 * marker, an equation) — those are not text to the reader either. Nothing for
 * a blank query. */
export function findMatches(editor: BodyEditor, query: string): SearchMatch[] {
  const needle = query.split('')
  if (needle.length === 0) return []
  const foldedNeedle = needle.map(fold)
  const first = foldedNeedle[0]
  const matches: SearchMatch[] = []
  editor.prosemirrorView.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    // Code units, like ProseMirror positions; atoms count as one character.
    const chars = node.textBetween(0, node.content.size, undefined, '\uFFFC').split('')
    const folded = chars.map(fold)
    for (let i = 0; i + needle.length <= chars.length; i++) {
      if (folded[i] !== first) continue
      let j = 1
      while (j < needle.length && folded[i + j] === foldedNeedle[j]) j++
      if (j === needle.length) matches.push({ pos: pos + 1 + i, end: pos + 1 + i + needle.length })
    }
    return false
  })
  return matches
}

/** The document range of a match, or null when the document has changed
 * under it (it no longer lies inside the text). */
function matchRange(editor: BodyEditor, match: SearchMatch): Range | null {
  const view = editor.prosemirrorView
  if (match.end > view.state.doc.content.size) return null
  try {
    const range = document.createRange()
    const start = view.domAtPos(match.pos)
    range.setStart(start.node, start.offset)
    const end = view.domAtPos(match.end)
    range.setEnd(end.node, end.offset)
    return range
  } catch {
    return null
  }
}

/** Removes every search highlight from the note. */
export function clearSearchHighlights(): void {
  CSS.highlights.delete(MATCH_HIGHLIGHT)
  CSS.highlights.delete(ACTIVE_HIGHLIGHT)
}

/** Paints the matches over the editor's text: all of them in one colour, the
 * current one stronger. */
export function paintSearchHighlights(
  editor: BodyEditor,
  matches: SearchMatch[],
  current: number
): void {
  const all = new Highlight()
  const active = new Highlight()
  matches.forEach((match, i) => {
    const range = matchRange(editor, match)
    if (range !== null) (i === current ? active : all).add(range)
  })
  CSS.highlights.set(MATCH_HIGHLIGHT, all)
  if (current >= 0 && current < matches.length) CSS.highlights.set(ACTIVE_HIGHLIGHT, active)
  else CSS.highlights.delete(ACTIVE_HIGHLIGHT)
}

/** The nearest ancestor that scrolls (the note's scroll container). */
function scrollParentOf(el: Element): HTMLElement | null {
  let node = el.parentElement
  while (node !== null) {
    const style = getComputedStyle(node)
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return node
    node = node.parentElement
  }
  return null
}

/** Scrolls the match to the middle of the scroll container. */
export function scrollMatchIntoView(editor: BodyEditor, match: SearchMatch): void {
  const range = matchRange(editor, match)
  const scroller = scrollParentOf(editor.prosemirrorView.dom)
  if (range === null || scroller === null) return
  const rect = range.getBoundingClientRect()
  const box = scroller.getBoundingClientRect()
  scroller.scrollTo({
    top: scroller.scrollTop + (rect.top - box.top) - scroller.clientHeight / 2 + rect.height / 2,
    behavior: 'smooth'
  })
}

/** The note text selected right now: the editor's own selection, else what
 * the browser selected inside the editor (a drag made outside ProseMirror's
 * handling, as a right-button drag can be). Blank when nothing is. */
export function selectedNoteText(editor: BodyEditor): string {
  const own = editor.getSelectedText().trim()
  if (own !== '') return own
  const dom = window.getSelection()
  if (dom === null || dom.isCollapsed || dom.anchorNode === null) return ''
  if (!editor.prosemirrorView.dom.contains(dom.anchorNode)) return ''
  return dom.toString().trim()
}

/** Where the selection starts, in document positions: a search opened now
 * begins at the first match from here — the selected text's own first
 * occurrence, when there is one. */
export function selectionStart(editor: BodyEditor): number {
  const view = editor.prosemirrorView
  const dom = window.getSelection()
  if (
    dom !== null &&
    !dom.isCollapsed &&
    dom.anchorNode !== null &&
    view.dom.contains(dom.anchorNode)
  ) {
    try {
      return view.posAtDOM(dom.anchorNode, dom.anchorOffset)
    } catch {
      // Not a position the document knows: the editor's own will do.
    }
  }
  return view.state.selection.from
}
