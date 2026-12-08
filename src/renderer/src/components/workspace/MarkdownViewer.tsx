import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
  useCreateBlockNote
} from '@blocknote/react'
import { BlockNoteView } from '@blocknote/mantine'
import '@blocknote/mantine/style.css'
import {
  calloutSlashMenuItem,
  qaSlashMenuItem,
  bodySchema,
  calloutsToMarkdown,
  parseCalloutsFromMarkdown
} from './markdown/CalloutBlock'
import {
  citedCounts,
  insertCitation,
  parseLinkTarget,
  referenceLineFor,
  syncCitations,
  type CitationTarget
} from './markdown/citation'
import { openCitation } from './markdown/CitationInline'
import { decodeCitationHtml } from '@shared/citation'
import { BlockSideMenu } from './markdown/SideMenuOffset'
import { ImportModeDialog } from './markdown/ImportModeDialog'
import { useScrollMemory } from './useScrollMemory'
import { EditorFormattingToolbar } from './markdown/FormattingToolbar'
import {
  handleInlineMathInput,
  inlineMathSlashMenuItem,
  mathSlashMenuItem
} from './markdown/MathBlock'
import {
  dismissDropCursor,
  importMediaFile,
  isMediaDrag,
  mediaDrops,
  unsupportedDropMessage,
  unsupportedDropNames,
  vaultMediaUrl,
  type MediaDrop
} from './markdown/media'
import { mediaSlashMenuItems } from './markdown/MediaBlock'
import { setMarkdownHost } from './markdown/host'
import {
  handleQaDividerKey,
  handleQaEmptyQuestionBackspace,
  onEdgeVisualLine
} from './markdown/QaBlock'
import type { QaEditorLike } from './markdown/QaBlock'
import { useVault } from '../../state/VaultContext'
import { useToast } from '../../state/ToastContext'
import { parseFrontmatter } from './markdown/frontmatter'
import type { FrontmatterData, FrontmatterValue } from './markdown/frontmatter'
import { DatePicker } from './markdown/DatePicker'
import type { ImportMode, PdfRefResolution } from '@shared/types'
import { updateBody } from '../../lib/vaultClient'
import { btnIcon, revealablePath } from '../../lib/ui'
import { ChevronDownIcon, ChevronUpIcon, XIcon } from '../icons'
import {
  forgetNote,
  markNoteSaved,
  registerBodyEditor,
  setNoteDirty
} from './markdown/editorRegistry'
import { PdfPreviewPopover } from './PdfPreviewPopover'
import {
  clearSearchHighlights,
  findMatches,
  paintSearchHighlights,
  scrollMatchIntoView,
  selectedNoteText,
  selectionStart,
  type SearchMatch
} from './markdown/search'

interface MarkdownViewerProps {
  vaultId: string
  relPath: string
  /** The tab showing this note, for remembering its reading position across
   * tab switches (see `useScrollMemory`). */
  tabId?: string
}

interface LoadState {
  relPath: string
  frontmatter: FrontmatterData
  content?: string
  error?: string
  /** The body editor's key: changes only when the content was reloaded for a
   * change on disk (see `reloadBody`), so that — and only that — remounts it. */
  bodyKey: number
}

function serializePropertyValue(value: FrontmatterValue): string {
  return Array.isArray(value) ? value.join(', ') : value
}

/**
 * Replace one property's line(s) inside the frontmatter block on disk. Lists
 * are stored inline (`key: [a, b]`); scalars keep their raw text.
 */
async function updateProperty(
  vaultId: string,
  relPath: string,
  key: string,
  text: string,
  wasList: boolean
): Promise<boolean> {
  const res = await window.api.vault.readFile({ id: vaultId, relPath })
  if (!res.ok) return false
  const lines = new TextDecoder('utf-8').decode(res.data).split('\n')
  if (lines[0]?.trim() !== '---') return false
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      close = i
      break
    }
  }
  if (close === -1) return false

  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const keyRe = new RegExp(`^${escaped}:`)
  let start = -1
  for (let i = 1; i < close; i++) {
    if (!/^[ \t]/.test(lines[i]) && keyRe.test(lines[i].trimEnd())) {
      start = i
      break
    }
  }
  if (start === -1) return false

  // Consume the key line plus any indented continuation (dash-list) lines.
  let end = start + 1
  while (end < close && /^[ \t]/.test(lines[end])) end += 1

  const t = text.trim()
  const line =
    t === ''
      ? `${key}: `
      : wasList
        ? `${key}: [${t
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v !== '')
            .join(', ')}]`
        : `${key}: ${t}`
  lines.splice(start, end - start, line)

  const write = await window.api.vault.writeFile({
    id: vaultId,
    relPath,
    data: new TextEncoder().encode(lines.join('\n'))
  })
  return write.ok
}

function cleanQuoted(text: string): string {
  const t = text.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

/**
 * Normalize the multi-value property blocks (`aliases`, `Categories`) into
 * the one canonical inline syntax (`key: [a, b]`), so both keys are stored
 * the same way in the md file. Accepts the raw file text; rewrites the file
 * when a block uses another shape (dash lists or scalar commas) and returns
 * the normalized text, or null when nothing needed rewriting.
 */
async function normalizeListSyntax(
  vaultId: string,
  relPath: string,
  raw: string
): Promise<string | null> {
  const lines = raw.split('\n')
  if (lines[0]?.trim() !== '---') return null
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') {
      close = i
      break
    }
  }
  if (close === -1) return null

  const updates: Array<{ start: number; end: number; line: string }> = []
  for (let i = 1; i < close; i++) {
    const line = lines[i] ?? ''
    if (/^[ \t]/.test(line)) continue
    const sep = line.indexOf(':')
    if (sep === -1) continue
    const key = line.slice(0, sep).trim()
    if (!isListKey(key)) continue
    const value = line.slice(sep + 1).trim()
    if (value.startsWith('[') && value.endsWith(']')) continue // canonical already
    const items: string[] = []
    let end = i + 1
    if (value === '') {
      // YAML block list: `key:` followed by indented `- item` lines.
      while (end < close) {
        const m = /^[ \t]*-[ \t]?(.*)$/.exec(lines[end] ?? '')
        if (m === null) break
        items.push(cleanQuoted(m[1] ?? ''))
        end += 1
      }
    } else {
      // Scalar with commas: `key: a, b`.
      for (const part of value.split(',')) {
        const v = cleanQuoted(part)
        if (v !== '') items.push(v)
      }
    }
    if (items.length === 0) continue
    updates.push({ start: i, end, line: `${key}: [${items.join(', ')}]` })
  }
  if (updates.length === 0) return null

  for (const u of updates.reverse()) lines.splice(u.start, u.end - u.start, u.line)
  const out = lines.join('\n')
  const write = await window.api.vault.writeFile({
    id: vaultId,
    relPath,
    data: new TextEncoder().encode(out)
  })
  if (!write.ok) {
    console.error('[properties] Failed to normalize list syntax:', write.error.message)
    return null
  }
  return out
}

/**
 * Notion-style always-live editor for the whole note body: a single
 * BlockNote (ProseMirror/TipTap) block-based WYSIWYG surface — the rendered
 * content and the editable content are the same thing, so there is no edit
 * mode at all. Blocks support drag handles, the "/" insert menu and
 * placeholders natively. Changes auto-save (debounced) as markdown into the
 * file; the frontmatter block is never touched.
 */
function BodyEditor({
  vaultId,
  relPath,
  initial
}: {
  vaultId: string
  relPath: string
  initial: string
}): React.JSX.Element {
  // Freeze the initial markdown at mount so parent re-renders (e.g. after a
  // property commit) never reset the editor mid-typing.
  const [initialOnce] = useState(initial)
  const { openFile, refreshTree } = useVault()
  const toast = useToast()
  // An external file brought into the editor: the user chooses how the note
  // keeps it (ImportModeDialog). One prompt at a time; the files of a
  // multi-file drop queue up behind it.
  const importQueueRef = useRef<Array<{ file: File; resolve: (mode: ImportMode | null) => void }>>(
    []
  )
  const [importPrompt, setImportPrompt] = useState<{ file: File } | null>(null)
  const chooseImportMode = useCallback(
    (file: File): Promise<ImportMode | null> =>
      new Promise((resolve) => {
        importQueueRef.current.push({ file, resolve })
        setImportPrompt((current) => current ?? { file })
      }),
    []
  )
  const settleImport = useCallback((mode: ImportMode | null): void => {
    importQueueRef.current.shift()?.resolve(mode)
    setImportPrompt(importQueueRef.current[0] ?? null)
  }, [])

  // A file dropped into or pasted into the editor (BlockNote routes it to the
  // image/video block its MIME type matches) is copied, moved or referenced —
  // as chosen when it is brought in — next to this note, and shown through
  // the vault protocol (MediaBlock.tsx).
  const editor = useCreateBlockNote(
    {
      schema: bodySchema,
      uploadFile: async (file) => {
        try {
          // Pasted data has no file behind it: it can only be stored.
          const mode =
            window.fileBridge.getPathForFile(file) === '' ? 'copy' : await chooseImportMode(file)
          if (mode === null) return '' // declined: nothing is embedded
          const url = await importMediaFile(vaultId, file, relPath, mode)
          if (mode !== 'reference') void refreshTree()
          return url
        } catch (err) {
          console.error('[viewer] Failed to bring the file into the vault:', err)
          toast.push(
            'error',
            `Could not embed "${file.name}": ${err instanceof Error ? err.message : String(err)}`
          )
          throw err
        }
      }
    },
    [initialOnce, relPath, toast, chooseImportMode]
  )
  // Dev-only: the live editor on `window`, to inspect editor UI from the
  // DevTools console (e.g. `__rdEditor.getExtension('sideMenu')`).
  useEffect(() => {
    if (!import.meta.env.DEV) return
    Object.assign(window, { __rdEditor: editor })
    return () => {
      Reflect.deleteProperty(window, '__rdEditor')
    }
  }, [editor])

  // ⌘/Ctrl-F finds text in the note (the app menu has no such accelerator, so
  // the key reaches the renderer): the text selected at that moment — e.g.
  // dragged over with the right button — becomes the query, and the search
  // starts at the first match from the selection. The matches are painted
  // over the text (markdown/search.ts); Enter / ⇧Enter step through them,
  // Escape closes. A bar like the PDF's.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([])
  const [searchIndex, setSearchIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  // Mirrors for the handlers that run between renders (the key listener, the
  // editor's onChange).
  const searchOpenRef = useRef(false)
  const searchQueryRef = useRef('')
  const searchIndexRef = useRef(0)
  // Where a search starts: the selection when it was opened.
  const searchFromRef = useRef(0)
  const searchTimerRef = useRef<number | null>(null)

  const cancelSearchRefresh = useCallback((): void => {
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current)
    searchTimerRef.current = null
  }, [])

  // Finds the query and shows the matches. After an edit (`afterEdit`) the
  // current match stays the current one (as far as there are matches) and the
  // view stays exactly where the user put it: re-finding must repaint the
  // highlights, never yank the scroll back to a match while they type. A
  // search the user runs (typed, opened) starts at the first match from where
  // it was opened — the selected text's own occurrence — for that one run
  // only, so editing the query then starts from the top, as any find bar does;
  // and it scrolls to the match.
  const runSearch = useCallback(
    (query: string, afterEdit: boolean): void => {
      const found = query === '' ? [] : findMatches(editor, query)
      let index = 0
      if (found.length > 0) {
        const at = found.findIndex((match) => match.pos >= searchFromRef.current)
        index = afterEdit ? Math.min(searchIndexRef.current, found.length - 1) : at === -1 ? 0 : at
      }
      searchFromRef.current = 0
      searchIndexRef.current = index
      setSearchMatches(found)
      setSearchIndex(index)
      paintSearchHighlights(editor, found, index)
      if (found.length > 0 && !afterEdit) scrollMatchIntoView(editor, found[index])
    },
    [editor]
  )

  const onSearchInput = (value: string): void => {
    setSearchQuery(value)
    searchQueryRef.current = value
    cancelSearchRefresh()
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null
      if (searchOpenRef.current) runSearch(value, false)
    }, 200)
  }

  const openSearch = useCallback((): void => {
    searchOpenRef.current = true
    searchFromRef.current = selectionStart(editor)
    cancelSearchRefresh()
    const selected = selectedNoteText(editor)
    if (selected !== '') {
      setSearchQuery(selected)
      searchQueryRef.current = selected
    }
    setSearchOpen(true)
    runSearch(searchQueryRef.current, false)
    // The input mounts with the bar: focus it on the next frame, its text
    // selected so typing replaces it.
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [editor, runSearch, cancelSearchRefresh])

  const closeSearch = useCallback((): void => {
    searchOpenRef.current = false
    cancelSearchRefresh()
    clearSearchHighlights()
    setSearchMatches([])
    setSearchIndex(0)
    setSearchOpen(false)
  }, [cancelSearchRefresh])

  const goToMatch = (index: number): void => {
    const total = searchMatches.length
    if (total === 0) return
    const next = ((index % total) + total) % total
    searchIndexRef.current = next
    setSearchIndex(next)
    paintSearchHighlights(editor, searchMatches, next)
    scrollMatchIntoView(editor, searchMatches[next])
  }

  // ⌘/Ctrl-F opens the search; Escape closes it (Enter and ⇧Enter are the
  // input's own).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && searchOpenRef.current) {
        e.preventDefault()
        closeSearch()
        return
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault()
        openSearch()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSearch, closeSearch])

  // The highlights live in the DOM: they go when the note does.
  useEffect(() => () => clearSearchHighlights(), [])

  // An edit moves the text under the highlights: find again (debounced),
  // keeping the current match and the view where it is — never a scroll to
  // the match while the user types (see `runSearch`).
  const scheduleSearchRefresh = useCallback((): void => {
    if (!searchOpenRef.current) return
    cancelSearchRefresh()
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null
      if (searchOpenRef.current) runSearch(searchQueryRef.current, true)
    }, 300)
  }, [cancelSearchRefresh, runSearch])
  const saveTimerRef = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  /** Inline citations present after the last change, so a deleted one can be
   * told from a newly added one (see the onChange handler). */
  const citedRef = useRef<Map<string, number>>(new Map())
  /** Re-entrancy guard: removing a reference entry fires onChange again. */
  const pruningRef = useRef(false)
  /** The editor's wrapper — a stable ancestor of the editor DOM, which is
   * recreated whenever the editor remounts (`useCreateBlockNote` deps, hot
   * reload), so the capture-phase handlers below attach here. */
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  /** ⌘-hover preview of a citation — an inline `[^n]` marker or its
   * reference link: the same popover as a PDF property's hover, focused on
   * the cited page with the passage highlighted. `resolved` is set once the
   * main process has classified the reference (vault / external / missing). */
  const [citationPreview, setCitationPreview] = useState<{
    rect: DOMRect
    target: CitationTarget
    resolved: PdfRefResolution | null
  } | null>(null)
  /** The citation under the pointer (whether or not ⌘ is held), so pressing
   * ⌘ while already hovering opens the preview too. */
  const citationHoverRef = useRef<{ el: Element; target: CitationTarget } | null>(null)
  const citationHideRef = useRef<number | null>(null)
  /** The target currently shown, so a repeated trigger (⌘ pressed again
   * while hovering) doesn't tear the preview down and reload the PDF. */
  const citationOpenRef = useRef<CitationTarget | null>(null)
  /** The hover effect's hide controls, for the popover's own enter/leave. */
  const citationHideApiRef = useRef<{ cancel: () => void; schedule: () => void }>({
    cancel: () => {},
    schedule: () => {}
  })

  const saveNow = async (): Promise<void> => {
    if (!dirtyRef.current) return
    dirtyRef.current = false
    try {
      const markdown = await calloutsToMarkdown(editor)
      const ok = await updateBody(vaultId, relPath, `${markdown}\n`)
      if (!ok) {
        console.error('[viewer] Failed to save the note body.')
        dirtyRef.current = true
        setNoteDirty(relPath, true)
        return
      }
      // Saved: the tree sync compares the file on disk with this body when a
      // change is reported for the note — our own write reads back the same.
      markNoteSaved(relPath, markdown)
      setNoteDirty(relPath, false)
    } catch (err) {
      console.error('[viewer] Failed to save the note body:', err)
      dirtyRef.current = true
      setNoteDirty(relPath, true)
    }
  }

  const scheduleSave = (): void => {
    dirtyRef.current = true
    setNoteDirty(relPath, true)
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void saveNow()
    }, 600)
  }

  // Load the markdown body into blocks once the editor exists, promoting
  // `> [!type]` quotes into callout blocks.
  useEffect(() => {
    if (editor === undefined) return
    try {
      if (initialOnce.trim() === '') return
      const blocks = parseCalloutsFromMarkdown(editor, initialOnce, vaultId)
      if (blocks.length === 0) return
      pruningRef.current = true
      try {
        editor.replaceBlocks(
          editor.document,
          blocks as unknown as Parameters<typeof editor.replaceBlocks>[1]
        )
      } finally {
        // Loading replaces the whole document: nothing was "deleted".
        citedRef.current = citedCounts(editor)
        pruningRef.current = false
      }
    } catch (err) {
      console.error('[viewer] Failed to load the note body:', err)
    }
  }, [editor, initialOnce, vaultId])

  // Publish the mounted editor so "Paste as citation" on this note (the
  // editor's or the file tree's context menu) can go through it — the change
  // autosaves and shows at once, instead of writing the file underneath
  // unsaved edits — and tell the main process, so the editor's native text
  // menu can offer the item.
  useEffect(() => {
    registerBodyEditor(relPath, editor)
    void window.api.app.setCitationPasteTarget({ relPath })
    return () => {
      registerBodyEditor(relPath, null)
      forgetNote(relPath)
      void window.api.app.setCitationPasteTarget(null)
    }
  }, [editor, relPath])

  // Flush pending changes when the component unmounts (file switch).
  useEffect(
    () => () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      if (!dirtyRef.current) return
      void (async (): Promise<void> => {
        const markdown = await calloutsToMarkdown(editor)
        void updateBody(vaultId, relPath, `${markdown}\n`)
      })()
    },
    [editor, vaultId, relPath]
  )

  // "Copy as citation" in the PDF viewer puts the citation on the clipboard as
  // HTML (see shared/citation.ts). Pasting it here inserts a `[^n]` marker at
  // the caret and its definition under `## References`. Captured before the
  // editor's own paste handling, which would insert the raw span instead.
  useEffect(() => {
    const el = wrapperRef.current
    if (!el) return
    const onPaste = (e: ClipboardEvent): void => {
      // A pasted file that is not media is turned away here, before the
      // editor's own paste handling: BlockNote's generic file block accepts
      // anything and would quietly upload it into the vault.
      const unsupported = e.clipboardData === null ? [] : unsupportedDropNames(e.clipboardData)
      if (unsupported.length > 0) {
        e.preventDefault()
        e.stopPropagation()
        toast.push('error', unsupportedDropMessage(unsupported))
        return
      }
      const payload = decodeCitationHtml(e.clipboardData?.getData('text/html') ?? '')
      if (payload === null) return
      e.preventDefault()
      e.stopPropagation()
      insertCitation(editor, payload)
    }
    el.addEventListener('paste', onPaste, true)
    return () => el.removeEventListener('paste', onPaste, true)
  }, [editor, toast])

  // Links to vault files — the reference entries (`[smith2023, p.4](papers/x.pdf#page=4)`)
  // — must not navigate the window: open the file instead, at the page when
  // anchored. Web links keep the editor's default (opened externally).
  // Captured on the wrapper, before the editor's own link click handling
  // (BlockNote's link mark opens `href` in a new window on click, which in
  // Electron ends up in the system browser). Any anchor whose href is not a
  // web link counts as a vault link, whichever node rendered it.
  useEffect(() => {
    const el = wrapperRef.current
    if (!el) return
    const onClick = (e: MouseEvent): void => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey) return
      const target = e.target
      if (!(target instanceof Element)) return
      const href = target.closest('a[href]')?.getAttribute('href')?.trim() ?? ''
      if (href === '' || /^(https?:|mailto:|javascript:|#)/i.test(href)) return
      e.preventDefault()
      e.stopPropagation()
      void openCitation(parseLinkTarget(href) ?? { ref: href }, vaultId, openFile)
    }
    el.addEventListener('click', onClick, true)
    return () => el.removeEventListener('click', onClick, true)
  }, [vaultId, openFile])

  // Right-click on a link to a vault file or folder in the note body: the file
  // tree's context menu on the link's target (`showLinkMenu`). Web links keep
  // the editor's usual text menu. Any other link has its default suppressed at
  // once — Chromium then never asks for a menu, so the text menu never appears
  // over this one — and a target that doesn't resolve to a vault entry gets no
  // menu, as a click on it opens nothing. The properties panel does the same
  // for its own values (`Properties`).
  useEffect(() => {
    const el = wrapperRef.current
    if (el === null) return
    const onContextMenu = (e: MouseEvent): void => {
      const target = e.target
      if (!(target instanceof Element)) return
      const href = target.closest('a[href]')?.getAttribute('href')?.trim() ?? ''
      if (href === '' || /^(https?:|mailto:|javascript:|#)/i.test(href)) return
      e.preventDefault()
      e.stopPropagation()
      showLinkMenu(vaultId, linkRefOf(href))
    }
    el.addEventListener('contextmenu', onContextMenu, true)
    return () => el.removeEventListener('contextmenu', onContextMenu, true)
  }, [vaultId])

  // ⌘-hover preview over a citation — an inline `[^n]` marker (its target
  // read from the reference entry) or a reference link into a vault PDF.
  // Opens while hovering with ⌘ held (either press order), then stays open
  // while the citation or the preview itself is hovered, even after ⌘ is
  // released — the same trigger as a PDF property's hover. Vault/external
  // classification comes from the `resolvePdfRef` handler, not from string
  // heuristics. Entries with nothing to preview — plain text, a web page —
  // open no popover (a web page is opened in the browser on click).
  useEffect(() => {
    const el = wrapperRef.current
    if (el === null) return
    const cancelHide = (): void => {
      if (citationHideRef.current !== null) {
        window.clearTimeout(citationHideRef.current)
        citationHideRef.current = null
      }
    }
    // Hiding is delayed so the pointer can travel from the citation into
    // the preview popover without it flickering away.
    const scheduleHide = (): void => {
      cancelHide()
      citationHideRef.current = window.setTimeout(() => {
        citationHideRef.current = null
        citationOpenRef.current = null
        setCitationPreview(null)
      }, 150)
    }
    citationHideApiRef.current = { cancel: cancelHide, schedule: scheduleHide }
    const citationUnder = (
      node: EventTarget | null
    ): { el: Element; target: CitationTarget } | null => {
      if (!(node instanceof Element)) return null
      const marker = node.closest<HTMLElement>('[data-inline-content-type="citation"]')
      if (marker !== null) {
        const id = marker.dataset.id ?? ''
        const entry = id === '' ? null : referenceLineFor(editor, id)
        return entry === null || entry.target === null ? null : { el: marker, target: entry.target }
      }
      const link = node.closest<HTMLAnchorElement>('a[href]')
      if (link === null) return null
      const target = parseLinkTarget(link.getAttribute('href') ?? '')
      // Reference entries point at a page of a vault PDF; web links carry
      // no resolvable `ref` and parse to nothing.
      return target !== null && target.page !== undefined ? { el: link, target } : null
    }
    const open = (hit: { el: Element; target: CitationTarget }): void => {
      // Each event re-reads the entry, so targets compare by value.
      const shown = citationOpenRef.current
      if (
        shown !== null &&
        shown.ref === hit.target.ref &&
        shown.page === hit.target.page &&
        shown.search === hit.target.search &&
        shown.len === hit.target.len
      ) {
        cancelHide()
        return
      }
      cancelHide()
      citationOpenRef.current = hit.target
      const rect = hit.el.getBoundingClientRect()
      setCitationPreview({ rect, target: hit.target, resolved: null })
      const settle = (resolved: PdfRefResolution): void => {
        // The pointer may have moved to another citation meanwhile: only
        // the preview this call belongs to gets the answer. A web page has
        // nothing to preview — like a text-only entry, no popover at all
        // (clicking the citation opens it in the browser).
        const skip = resolved.kind === 'url'
        if (skip && citationOpenRef.current === hit.target) citationOpenRef.current = null
        setCitationPreview((shown) =>
          shown === null || shown.target !== hit.target
            ? shown
            : skip
              ? null
              : { ...shown, resolved }
        )
      }
      void window.api.vault
        .resolvePdfRef({ id: vaultId, ref: hit.target.ref })
        .then((res) => {
          settle(res.ok ? res.data : { kind: 'missing' })
        })
        .catch(() => {
          settle({ kind: 'missing' })
        })
    }
    const onMouseOver = (e: MouseEvent): void => {
      const hit = citationUnder(e.target)
      if (hit === null) return
      const prev = citationHoverRef.current
      citationHoverRef.current = hit
      if (e.metaKey && (prev === null || prev.el !== hit.el)) open(hit)
    }
    const onMouseOut = (e: MouseEvent): void => {
      const hit = citationUnder(e.target)
      if (hit === null) return
      // Moving within the same citation (sup → its wrapper) keeps it open.
      if (e.relatedTarget instanceof Node && hit.el.contains(e.relatedTarget)) return
      citationHoverRef.current = null
      scheduleHide()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Meta') return
      const hover = citationHoverRef.current
      if (hover !== null) open(hover)
    }
    el.addEventListener('mouseover', onMouseOver, true)
    el.addEventListener('mouseout', onMouseOut, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      el.removeEventListener('mouseover', onMouseOver, true)
      el.removeEventListener('mouseout', onMouseOut, true)
      window.removeEventListener('keydown', onKeyDown)
      cancelHide()
      citationOpenRef.current = null
    }
  }, [editor, vaultId])

  const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light'

  // Typing `$x$` turns into an inline equation on the closing `$` (Notion's
  // text shortcut). A capture-phase keydown on the editor wrapper, so it runs
  // before the editor's own handlers see the `$`.
  useEffect(() => {
    const el = wrapperRef.current
    if (el === null) return
    const onKeyDown = (e: KeyboardEvent): void => {
      handleInlineMathInput(editor, e)
    }
    el.addEventListener('keydown', onKeyDown, true)
    return () => el.removeEventListener('keydown', onKeyDown, true)
  }, [editor])

  // An image or video dropped into the note becomes a block where it lands —
  // no block to create first. Handled here, in the capture phase, so the
  // editor's own file-drop handler never sees it (that one inserts a block
  // too, and swallows the error of a failed upload, leaving an empty block).
  // Any other file type is turned away with a notification, here and ahead
  // of the editor: its generic file block accepts anything, and would quietly
  // upload the file into the vault. A drop onto an empty media block's card
  // fills that card instead (MediaBlock.tsx).
  useEffect(() => {
    const el = wrapperRef.current
    if (el === null) return
    type BlockT = NonNullable<ReturnType<typeof editor.getBlock>>
    type Placement = 'before' | 'after' | 'last-child'
    const LIST_ITEM_TYPES = new Set([
      'numberedListItem',
      'bulletListItem',
      'checkListItem',
      'toggleListItem'
    ])

    /** The block under the pointer, and where the media goes relative to it:
     * before or after it — or inside a list item, as its last child (a
     * sibling would sit beside the item, or after the whole list for a
     * top-level one, not in it). */
    const insertionAt = (x: number, y: number): { block: BlockT; placement: Placement } | null => {
      const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('.bn-block-outer[data-id]')
      if (hit === null || hit === undefined) return null
      const block = editor.getBlock(hit.dataset.id ?? '')
      if (block === undefined) return null
      if (LIST_ITEM_TYPES.has(block.type)) return { block, placement: 'last-child' }
      const rect = hit.getBoundingClientRect()
      return { block, placement: (rect.top + rect.bottom) / 2 > y ? 'before' : 'after' }
    }

    const insertOne = async (drop: MediaDrop, x: number, y: number): Promise<void> => {
      const name =
        drop.source === 'vault'
          ? drop.relPath.slice(drop.relPath.lastIndexOf('/') + 1)
          : drop.file.name
      const partial =
        drop.kind === 'image'
          ? ({ type: 'image', props: { name } } as const)
          : ({ type: 'video', props: { name } } as const)
      const at = insertionAt(x, y)
      const last = editor.document[editor.document.length - 1]
      // An empty block under the pointer (a fresh paragraph) becomes the media
      // block itself; otherwise one is inserted where the pointer landed —
      // beside the block, or inside a list item — or at the end.
      const emptyUnder =
        at !== null && Array.isArray(at.block.content) && at.block.content.length === 0 ? at : null
      const id =
        emptyUnder !== null
          ? editor.updateBlock(emptyUnder.block, partial).id
          : at !== null
            ? editor.insertBlocks([partial], at.block, at.placement)[0]?.id
            : last === undefined
              ? undefined
              : editor.insertBlocks([partial], last, 'after')[0]?.id
      if (id === undefined) return
      try {
        // A vault file (dragged from the file tree) is referenced where it
        // is; an OS file is brought in as chosen (nothing, if declined).
        const url =
          drop.source === 'vault'
            ? vaultMediaUrl(vaultId, drop.relPath)
            : editor.uploadFile === undefined
              ? undefined
              : await editor.uploadFile(drop.file, id)
        if (typeof url === 'string' && url !== '') editor.updateBlock({ id }, { props: { url } })
        else if (emptyUnder === null && drop.source !== 'vault') editor.removeBlocks([id]) // declined: the placeholder goes
      } catch (err) {
        console.error('[viewer] Failed to embed the dropped file:', err)
        toast.push(
          'error',
          `Could not embed "${name}": ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const onDrop = (e: DragEvent): void => {
      const target = e.target
      const onMediaCard = target instanceof Element && target.closest('.rd-media-card') !== null
      const unsupported = e.dataTransfer === null ? [] : unsupportedDropNames(e.dataTransfer)
      const drops = e.dataTransfer === null ? [] : mediaDrops(e.dataTransfer)
      if (unsupported.length === 0 && drops.length === 0) return
      // Media onto a card is the card's own business (MediaBlock.tsx).
      if (onMediaCard && unsupported.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      if (target instanceof Element) dismissDropCursor(target)
      if (unsupported.length > 0) toast.push('error', unsupportedDropMessage(unsupported))
      if (onMediaCard) return
      for (const drop of drops) void insertOne(drop, e.clientX, e.clientY)
    }
    el.addEventListener('drop', onDrop, true)
    // A drop only fires where `dragover` was allowed; the editor allows it on
    // its own DOM, this covers the wrapper around it.
    const onDragOver = (e: DragEvent): void => {
      const dt = e.dataTransfer
      if (!isMediaDrag(dt)) return
      e.preventDefault()
      dt.dropEffect = 'copy'
    }
    el.addEventListener('dragover', onDragOver, true)
    return () => {
      el.removeEventListener('drop', onDrop, true)
      el.removeEventListener('dragover', onDragOver, true)
    }
  }, [editor, vaultId, toast])

  // Two default behaviors would convert an empty CALLOUT itself when the
  // caret is in its body: block-type keyboard shortcuts (⌘⇧7, ⌘⌥C, ...) and
  // markdown list input rules (typing "1. ", "- ", "[ ] "). A capture-phase
  // keydown on the editor wrapper runs before the editor's own handlers and
  // routes both into a nested child instead — Notion-style nesting.
  useEffect(() => {
    const el = wrapperRef.current
    if (el === null) return
    const onKeyDown = (e: KeyboardEvent): void => {
      // Q&A cards: keyboard flow across the question/answer divider — Enter on
      // an empty last question line or ArrowDown at its end moves into the
      // first answer line; ArrowUp at the start of the first answer line moves
      // back to the last question line; Backspace at the start of the first
      // answer line steps back into the question; Backspace at the start of an
      // empty question removes the card (instead of leaving its divider nested
      // under a plain paragraph). Handled before the editor's own keymap.
      if (
        (e.key === 'Enter' ||
          e.key === 'Backspace' ||
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === 'Enter' || !e.shiftKey)
      ) {
        const { $from } = editor.prosemirrorView.state.selection
        const atStart = $from.parentOffset === 0
        // "Start/end of the line" for the arrow keys means the first/last
        // VISUAL line of the block (a wrapped line ends before its text
        // does): compare the caret's edge with the block content's edge.
        const visual = editor as unknown as Parameters<typeof onEdgeVisualLine>[0]
        const atLineEnd =
          $from.parentOffset === $from.parent.content.size ||
          (e.key === 'ArrowDown' && onEdgeVisualLine(visual, 'end'))
        const atLineStart = atStart || (e.key === 'ArrowUp' && onEdgeVisualLine(visual, 'start'))
        if (
          e.key === 'Backspace' &&
          atStart &&
          handleQaEmptyQuestionBackspace(editor as unknown as QaEditorLike)
        ) {
          e.preventDefault()
          return
        }
        if (
          handleQaDividerKey(
            editor as unknown as QaEditorLike,
            e.key,
            e.key === 'ArrowUp' ? atLineStart : atStart,
            atLineEnd
          )
        ) {
          e.preventDefault()
          return
        }
      }
      const current = editor.getTextCursorPosition().block
      // Callouts and Q&A cards share the nesting behavior below.
      if (current.type !== 'callout' && current.type !== 'qa') return

      // (a) Block-type shortcuts: drop a fresh child and move the caret into
      // it, so the default shortcut converts that child.
      const key = e.key.toLowerCase()
      const isBlockShortcut =
        (e.metaKey || e.ctrlKey) &&
        ((e.altKey && ['0', '1', '2', '3', 'c'].includes(key)) ||
          (e.shiftKey && ['6', '7', '8', '9'].includes(key)))
      if (isBlockShortcut) {
        const inserted = editor.insertBlocks([{ type: 'paragraph' }], current, 'first-child')
        if (inserted.length > 0) editor.setTextCursorPosition(inserted[0], 'end')
        return
      }

      // (b) List input rules typed in the body: "1. ", "- ", "[ ] " followed
      // by space. The default input rule would convert the callout itself;
      // instead the marker is consumed and a list item becomes the callout's
      // first child, with the caret inside it.
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const bodyText = (current.content ?? [])
          .map((item) => (item as { text?: string }).text ?? '')
          .join('')
        const trimmed = bodyText.trim()
        const isNumbered = /^\d+\.$/.test(trimmed)
        const isBullet = /^[-*+]$/.test(trimmed)
        const isCheck = /^\[ ?\]$/.test(trimmed)
        if (isNumbered || isBullet || isCheck) {
          e.preventDefault()
          const listType = isNumbered
            ? 'numberedListItem'
            : isCheck
              ? 'checkListItem'
              : 'bulletListItem'
          editor.updateBlock(current, { content: [] })
          const inserted = editor.insertBlocks(
            [{ type: listType, content: [] }],
            current,
            'first-child'
          )
          if (inserted.length > 0) editor.setTextCursorPosition(inserted[0], 'end')
        }
      }
    }
    el.addEventListener('keydown', onKeyDown, true)
    return () => el.removeEventListener('keydown', onKeyDown, true)
  }, [editor])

  // The `/` menu: BlockNote's defaults plus the callout, Q&A and math blocks.
  // They are spliced in right after the defaults' own "Advanced" items — group
  // headings render per contiguous run, so appending them at the end would
  // produce a second, duplicate "Advanced" heading. Each item also gets a
  // gray syntax hint (its markdown trigger) shown on the right edge.
  const SYNTAX_BADGES: Array<[RegExp, string]> = [
    [/^heading 1$/, '#'],
    [/^heading 2$/, '##'],
    [/^heading 3$/, '###'],
    [/^bullet list$/, '-'],
    [/^numbered list$/, '1.'],
    [/^check ?list$|^to-?do list$/, '[ ]'],
    [/^toggle list$/, '»'],
    [/^quote$/, '>'],
    [/^code block$/, '```'],
    [/^divider$/, '---'],
    [/^callout$/, '> [!note]'],
    [/^math$/, '$$'],
    [/^inline equation$/, '$…$'],
    [/^image$/, '![]()'],
    [/^video$/, '![]()']
  ]
  const slashItems = (() => {
    // BlockNote's own Image/Video items pop up its upload panel right after
    // inserting the block; ours (MediaBlock.tsx) insert the block alone — its
    // card already offers upload and drop.
    const defaults = getDefaultReactSlashMenuItems(editor).filter(
      (item) => !/^(image|video)$/.test(item.title.toLowerCase())
    )
    const custom = [
      calloutSlashMenuItem(editor),
      qaSlashMenuItem(editor),
      mathSlashMenuItem(editor),
      inlineMathSlashMenuItem(editor),
      ...mediaSlashMenuItems(editor)
    ]
    const lastAdvanced = defaults.reduce(
      (last, item, index) => (item.group === 'Advanced' ? index : last),
      -1
    )
    const items =
      lastAdvanced === -1
        ? [...defaults, ...custom]
        : [...defaults.slice(0, lastAdvanced + 1), ...custom, ...defaults.slice(lastAdvanced + 1)]
    return items.map((item) => {
      const badge = SYNTAX_BADGES.find(([pattern]) => pattern.test(item.title.toLowerCase()))?.[1]
      const withBadge = badge === undefined ? item : { ...item, badge }
      // Notion behavior: a block inserted while the caret is in a callout's
      // or Q&A card's own body becomes its FIRST CHILD, not a sibling outside
      // it. The suggestion menu deletes the `/query` text before invoking
      // onItemClick, so it is safe to move the caret into a fresh child
      // here — the original handler then converts that empty paragraph
      // into the chosen block type, inside the card.
      return {
        ...withBadge,
        onItemClick: () => {
          const current = editor.getTextCursorPosition().block
          if (current.type === 'callout' || current.type === 'qa') {
            const inserted = editor.insertBlocks([{ type: 'paragraph' }], current, 'first-child')
            if (inserted.length > 0) editor.setTextCursorPosition(inserted[0], 'end')
          }
          withBadge.onItemClick()
        }
      }
    })
  })()

  return (
    <div ref={wrapperRef} className="md-wysiwyg-body">
      {searchOpen && (
        // Over the note's top-right corner, under the tab strip — where the
        // PDF's search bar is. Fixed, so it stays put while the note scrolls.
        <div className="fixed right-3 top-12 z-30 flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1.5 shadow-lg">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            placeholder="Search in note"
            spellCheck={false}
            className="w-44 bg-transparent text-sm text-ink outline-none placeholder:text-ink-soft"
            onChange={(e) => onSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                goToMatch(searchIndex + (e.shiftKey ? -1 : 1))
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeSearch()
              }
            }}
          />
          <span className="min-w-16 whitespace-nowrap text-center text-xs tabular-nums text-ink-soft">
            {searchQuery
              ? searchMatches.length > 0
                ? `${searchIndex + 1}/${searchMatches.length}`
                : 'No matches'
              : ''}
          </span>
          <button
            type="button"
            className={btnIcon}
            title="Previous match (Shift+Enter)"
            onClick={() => goToMatch(searchIndex - 1)}
          >
            <ChevronUpIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={btnIcon}
            title="Next match (Enter)"
            onClick={() => goToMatch(searchIndex + 1)}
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
      <BlockNoteView
        editor={editor}
        theme={theme}
        slashMenu={false}
        // The formatting toolbar is rendered below with the complete set of
        // inline formats (the default lacks inline code, clear-format and
        // separate color buttons).
        formattingToolbar={false}
        // The side menu is rendered below with a heading-aware handle offset.
        sideMenu={false}
        onChange={() => {
          // Deleting a citation's last superscript removes its reference
          // entry and compacts the remaining numbers ([2] becomes [1]). The
          // edits fire onChange again, hence the guard.
          if (pruningRef.current) return
          pruningRef.current = true
          try {
            citedRef.current = syncCitations(editor, citedRef.current)
          } finally {
            pruningRef.current = false
          }
          scheduleSave()
          scheduleSearchRefresh()
        }}
      >
        <EditorFormattingToolbar />
        <BlockSideMenu />
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) => {
            // The controller hands us the raw query and expects us to
            // narrow the list: match title, aliases and subtext.
            const q = query.trim().toLowerCase()
            if (q === '') return slashItems
            return slashItems.filter(
              (item) =>
                item.title.toLowerCase().includes(q) ||
                (item.aliases?.some((alias) => alias.toLowerCase().includes(q)) ?? false) ||
                (item.subtext?.toLowerCase().includes(q) ?? false)
            )
          }}
        />
      </BlockNoteView>
      {citationPreview !== null && citationPreview.resolved !== null && (
        <PdfPreviewPopover
          vaultId={vaultId}
          resolved={citationPreview.resolved}
          rect={citationPreview.rect}
          // The cited page with its passage; a plain page link previews the
          // page without a highlight.
          focus={
            citationPreview.target.page === undefined && citationPreview.target.search === undefined
              ? null
              : {
                  page: citationPreview.target.page ?? 1,
                  search: citationPreview.target.search ?? '',
                  len: citationPreview.target.len
                }
          }
          onReveal={() => {
            const resolved = citationPreview.resolved
            const absPath = resolved === null ? null : revealablePath(resolved)
            if (absPath === null) return
            void window.api.vault.revealPath({ absPath }).catch((err) => {
              console.error('[citation] Failed to reveal the file:', err)
            })
          }}
          onMouseEnter={() => {
            citationHideApiRef.current.cancel()
          }}
          onMouseLeave={() => {
            citationHideApiRef.current.schedule()
          }}
        />
      )}
      {importPrompt !== null && (
        <ImportModeDialog fileName={importPrompt.file.name} onChoose={settleImport} />
      )}
    </div>
  )
}

function isPdfKey(key: string): boolean {
  return key.toLowerCase() === 'pdf'
}

function isUrlValue(value: string): boolean {
  return /^https?:\/\//i.test(value.trim())
}

/** Where a link in a note points, as a click on it takes it: the destination
 * without its hash (`#page=3`). */
function linkRefOf(href: string): string {
  return parseLinkTarget(href)?.ref ?? href
}

/** The file menu on a link's target (a right-click in the note body or in the
 * properties panel): the target is resolved as a click resolves it, and a
 * vault file or folder gets the tree's menu — Open, Open in default app, Show
 * in Finder, Delete — carried out by the tree's menu handler. Anything else
 * (a web page, a path outside the vault, nothing found) gets no menu. */
function showLinkMenu(vaultId: string, ref: string): void {
  void window.api.vault
    .resolveLink({ id: vaultId, ref })
    .then((res) => {
      if (!res.ok || res.data.kind !== 'vault') return
      return window.api.app.showFileMenu({
        relPath: res.data.relPath,
        kind: res.data.isDirectory ? 'directory' : 'file'
      })
    })
    .catch((err) => {
      console.error('[viewer] Failed to open the link menu:', err)
    })
}

/** Whether a property value reads as a path to something local — a slash, a
 * file extension, or Obsidian's `[[target|alias]]` — as opposed to a title, a
 * name or a category; and if so, what it points at. Null otherwise. */
function propertyPathRef(text: string): string | null {
  const t = text.trim()
  if (t === '') return null
  const wiki = /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(t)
  if (wiki !== null) return linkRefOf(wiki[1].trim())
  if (!/[/\\]/.test(t) && !/\.[A-Za-z0-9]{1,8}$/.test(t)) return null
  return linkRefOf(t)
}

/** The local target under a right-click in the properties panel: a link's
 * destination (web links excluded — they keep the default), the `PDF`
 * reference's path, or a value written as a path. Null when there is none. */
function propertyContextRef(target: Element): string | null {
  const link = target.closest<HTMLAnchorElement>('a[href]')
  if (link !== null) {
    const href = link.getAttribute('href')?.trim() ?? ''
    if (href === '' || /^(https?:|mailto:|javascript:|#)/i.test(href)) return null
    return linkRefOf(href)
  }
  const reference = target.closest<HTMLElement>('[data-ref]')
  if (reference !== null) return reference.dataset.ref ?? null
  const value = target.closest<HTMLElement>('.md-property-value, .md-property-chip')
  return value === null ? null : propertyPathRef(value.textContent ?? '')
}

/** Fields rendered as a 5-star rating widget instead of a text value. */
function isRatingKey(key: string): boolean {
  const k = key.toLowerCase()
  return k === 'familiarity' || k === 'rating'
}

/** Multi-value fields rendered as individually editable chips. */
function isListKey(key: string): boolean {
  const k = key.toLowerCase()
  return k === 'aliases' || k === 'categories'
}

/** Fields edited with a native date picker (`Published Date`). */
function isDateKey(key: string): boolean {
  return key.toLowerCase() === 'published date'
}

/** Best-effort conversion of a stored value to the YYYY-MM-DD input format. */
function toDateInputValue(text: string): string {
  const t = text.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t
  const parsed = new Date(t)
  if (Number.isNaN(parsed.getTime())) return ''
  const y = parsed.getFullYear()
  const m = String(parsed.getMonth() + 1).padStart(2, '0')
  const d = String(parsed.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Convert an ISO date (YYYY-MM-DD) to the dd/mm/yyyy edit format. */
function isoToDdMmYyyy(iso: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim())
  if (parts === null) return ''
  return `${parts[3]}/${parts[2]}/${parts[1]}`
}

/** Parse a typed dd/mm/yyyy string into YYYY-MM-DD (null if not a real date). */
function parseDdMmYyyy(text: string): string | null {
  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim())
  if (parts === null) return null
  const day = Number(parts[1])
  const month = Number(parts[2])
  const year = Number(parts[3])
  const d = new Date(2000, month - 1, day)
  d.setFullYear(year)
  if (d.getDate() !== day || d.getMonth() !== month - 1) return null
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** The rating scale runs 0–`RATING_MAX` in half-star steps. */
const RATING_MAX = 5

/** Snap a stored rating to the half-star scale (0 when unreadable). */
function toRating(text: string): number {
  const n = Number.parseFloat(text)
  if (Number.isNaN(n)) return 0
  return Math.min(RATING_MAX, Math.max(0, Math.round(n * 2) / 2))
}

/**
 * The half-star a pointer event aims at inside star `n`: its left half rates
 * `n - 0.5`, its right half `n`. Measured from the button's own box (the glyph
 * layers are pointer-events: none).
 */
function ratingAt(e: React.MouseEvent<HTMLButtonElement>, n: number): number {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientX - rect.left < rect.width / 2 ? n - 0.5 : n
}

/** A click's target rating. A keyboard-triggered click (`detail` 0 — the
 * click count, which is also 0 on mousemove, so only meaningful here) has no
 * pointer position and rates the full star. */
function clickedRating(e: React.MouseEvent<HTMLButtonElement>, n: number): number {
  return e.detail === 0 ? n : ratingAt(e, n)
}

/** One star: the empty glyph underneath, the filled glyph clipped over the
 * `solid` share of its width (a half star = its left half) and the hover
 * `ghost` share next to it — all the same ⭐ glyph, so every state is the
 * same size. `solid` and `ghost` are 0, 0.5 or 1 (ghost ≤ 1 − solid). */
function RatingStar({
  n,
  solid,
  ghost,
  onHover,
  onRate
}: {
  n: number
  solid: number
  ghost: number
  onHover: (rating: number) => void
  onRate: (rating: number) => void
}): React.JSX.Element {
  const left = solid * 100
  const right = (1 - solid - ghost) * 100
  return (
    <button
      type="button"
      className="md-rating-star"
      title={`${n - 0.5} or ${n}`}
      aria-label={`Rate ${n} out of 5`}
      aria-pressed={solid === 1}
      onMouseEnter={(e): void => onHover(ratingAt(e, n))}
      onMouseMove={(e): void => onHover(ratingAt(e, n))}
      onClick={(e): void => onRate(clickedRating(e, n))}
    >
      <span className="md-rating-star-base">⭐</span>
      {solid > 0 && (
        <span className="md-rating-star-layer" style={{ clipPath: `inset(0 ${100 - left}% 0 0)` }}>
          ⭐
        </span>
      )}
      {ghost > 0 && (
        <span
          className="md-rating-star-layer ghost"
          style={{ clipPath: `inset(0 ${right}% 0 ${left}%)` }}
        >
          ⭐
        </span>
      )}
    </button>
  )
}

function RatingStars({
  value,
  pending,
  onRate
}: {
  value: number
  pending: boolean
  onRate: (rating: number) => void
}): React.JSX.Element {
  const [hover, setHover] = useState(0)
  // While hovering, the previewed rating renders as semi-transparent ghosts.

  // Hover preview: the kept part stays solid (⭐); the part the hover would
  // ADD or REMOVE renders as semi-transparent ghosts; the rest is empty (the
  // same ⭐ glyph, desaturated) — all in half-star steps.
  const target = hover === 0 ? value : hover
  const kept = Math.min(target, value)
  const max = Math.max(target, value)

  return (
    <div
      className={pending ? 'md-rating pending' : 'md-rating'}
      onMouseLeave={(): void => setHover(0)}
    >
      {Array.from({ length: RATING_MAX }, (_, index) => index + 1).map((n) => {
        const solid = Math.min(1, Math.max(0, kept - (n - 1)))
        const ghost = Math.min(1, Math.max(0, max - (n - 1))) - solid
        return (
          <RatingStar
            key={n}
            n={n}
            solid={solid}
            ghost={ghost}
            onHover={setHover}
            onRate={onRate}
          />
        )
      })}
    </div>
  )
}

function PropertyRow({
  entryKey,
  value,
  pending,
  onCommit,
  onOpenPdf,
  vaultId
}: {
  entryKey: string
  value: FrontmatterValue
  pending: boolean
  onCommit: (key: string, text: string, wasList: boolean) => void
  onOpenPdf: (ref: string) => void
  vaultId: string
}): React.JSX.Element {
  const isPdf = isPdfKey(entryKey)
  const serialized = serializePropertyValue(value)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(serialized)
  const [editIndex, setEditIndex] = useState<number | null>(null)
  const [syncedFrom, setSyncedFrom] = useState(serialized)
  const [dragOver, setDragOver] = useState(false)
  const [previewRect, setPreviewRect] = useState<DOMRect | null>(null)
  const [previewKind, setPreviewKind] = useState<PdfRefResolution | null>(null)
  const [dateRect, setDateRect] = useState<DOMRect | null>(null)
  const [hovering, setHovering] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [cmdDown, setCmdDown] = useState(false)
  const cancelRef = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const dateInputRef = useRef<HTMLInputElement | null>(null)
  const listInputRef = useRef<HTMLInputElement | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const hideTimer = useRef<number | null>(null)

  // Keep chip inputs sized to exactly their text (plus padding) so the pill
  // grows in step with typing instead of jumping ahead of it.
  const measureCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  useEffect(() => {
    if (!editing || !isListKey(entryKey)) return
    const el = listInputRef.current
    if (el === null) return
    const style = window.getComputedStyle(el)
    const ctx =
      measureCtxRef.current ??
      (measureCtxRef.current = document.createElement('canvas').getContext('2d'))
    if (ctx === null) return
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    const text = el.value !== '' ? el.value : el.placeholder
    const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)
    el.style.width = `${Math.ceil(ctx.measureText(text).width + padding + 2)}px`
  }, [editing, draft, editIndex, entryKey])

  const cancelHide = (): void => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
  }

  // Hiding is delayed so the pointer can travel from the link into the
  // preview popover without it flickering away.
  const scheduleHide = (): void => {
    cancelHide()
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null
      setHovering(false)
      setPreviewOpen(false)
      setPreviewKind(null)
      setPreviewRect(null)
    }, 150)
  }

  // Opens the preview popover: the main process resolves the reference
  // authoritatively (vault / external / missing) before content is shown.
  const openPreview = useCallback(
    (rect: DOMRect): void => {
      setPreviewRect(rect)
      setPreviewOpen(true)
      setPreviewKind(null)
      void window.api.vault
        .resolvePdfRef({ id: vaultId, ref: serialized })
        .then((res) => {
          setPreviewKind(res.ok ? res.data : { kind: 'missing' })
        })
        .catch(() => {
          setPreviewKind({ kind: 'missing' })
        })
    },
    [serialized, vaultId]
  )

  // Cmd-hover preview: opens while hovering with ⌘ held (either press
  // order), then stays open while the link or the preview itself is hovered
  // — even after ⌘ is released. Vault/external classification comes from
  // the `resolvePdfRef` handler, not from string heuristics.

  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      if (e.key !== 'Meta') return
      setCmdDown(true)
      if (hovering && previewRect !== null) openPreview(previewRect)
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === 'Meta') setCmdDown(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [hovering, openPreview, previewRect])

  // Re-sync the draft whenever the file (and thus the value) changes.
  if (serialized !== syncedFrom) {
    setSyncedFrom(serialized)
    setDraft(serialized)
  }

  useEffect(() => {
    if (!editing) return
    if (isDateKey(entryKey)) {
      dateInputRef.current?.focus()
      return
    }
    if (isListKey(entryKey)) {
      listInputRef.current?.focus()
      return
    }
    inputRef.current?.focus()
  }, [editing, entryKey])

  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      if (e.key === 'Meta') setCmdDown(true)
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === 'Meta') setCmdDown(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // Auto-grow the textarea to fit its content while editing.
  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.style.height = `${inputRef.current.scrollHeight}px`
    }
  }, [editing, draft])

  const commit = (): void => {
    if (cancelRef.current) {
      cancelRef.current = false
      setDraft(serialized)
      setEditing(false)
      return
    }
    // Values are stored on a single YAML line — soft line breaks collapse.
    const text = draft.replace(/\s*\n\s*/g, ' ').trim()
    if (text === serialized.trim()) {
      setEditing(false)
      return
    }
    onCommit(entryKey, text, Array.isArray(value))
    setEditing(false)
  }

  const startEditing = (): void => {
    if (editing) return
    setDraft(isDateKey(entryKey) ? isoToDdMmYyyy(toDateInputValue(serialized)) : serialized)
    setEditing(true)
  }

  const openExternal = (url: string): void => {
    void window.api.app.openExternal({ url }).catch((err) => {
      console.error('[properties] Failed to open the URL:', err)
    })
  }

  // Clicking anywhere in the row enters edit mode (URL links stop propagation
  // so they open the page instead).
  const rowClick = (): void => {
    if (editing || isRatingKey(entryKey)) return
    if (isDateKey(entryKey)) {
      setDateRect(rowRef.current?.getBoundingClientRect() ?? null)
    }
    startEditing()
  }

  // Rating fields (`Familiarity`, `Rating`) use the star widget instead of a
  // text value — clicking a star commits (its left half = n − 0.5), the X
  // clears the rating.
  if (isRatingKey(entryKey)) {
    return (
      <div className="md-property md-property-rating">
        <span className="md-property-key">{entryKey}</span>
        <div className="md-property-values">
          <RatingStars
            value={toRating(serialized)}
            pending={pending}
            onRate={(n) => onCommit(entryKey, String(n), false)}
          />
          <button
            type="button"
            className="md-property-clear"
            title="Clear rating"
            aria-label="Clear rating"
            onClick={() => onCommit(entryKey, '', false)}
          >
            <X className="md-property-clear-icon" />
          </button>
        </div>
      </div>
    )
  }

  // Multi-value fields (`aliases`, `Categories`): chips where clicking the
  // row adds a value, clicking a chip edits it, and hovering a chip reveals
  // a delete cross.
  if (isListKey(entryKey)) {
    const items = Array.isArray(value)
      ? value
      : serialized.trim() === ''
        ? []
        : serialized
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v !== '')
    const commitListEdit = (): void => {
      const next = [...items]
      const text = draft.trim()
      if (text === '') {
        setEditing(false)
        setEditIndex(null)
        return
      }
      if (editIndex === null) {
        if (!next.includes(text)) next.push(text)
      } else if (editIndex < next.length) {
        next[editIndex] = text
      }
      const joined = next.filter((v) => v !== '').join(', ')
      if (joined !== serialized.trim()) onCommit(entryKey, joined, true)
      setEditing(false)
      setEditIndex(null)
    }
    const startAdd = (): void => {
      if (editing) return
      setDraft('')
      setEditIndex(null)
      setEditing(true)
    }
    return (
      <div
        className="md-property"
        onClick={() => {
          if (editing) return
          startAdd()
        }}
      >
        <span className="md-property-key">{entryKey}</span>
        <div className="md-property-values">
          {items.map((item, i) =>
            editing && editIndex === i ? (
              <input
                key={`${entryKey}-${item}-${i}-edit`}
                ref={listInputRef}
                type="text"
                className={pending ? 'md-property-chip-input pending' : 'md-property-chip-input'}
                value={draft}
                spellCheck={false}
                aria-label={`Value of ${entryKey}`}
                onChange={(e) => {
                  setDraft(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitListEdit()
                  }
                  if (e.key === 'Escape') {
                    setEditing(false)
                    setEditIndex(null)
                  }
                }}
                onBlur={commitListEdit}
              />
            ) : (
              <span
                key={`${entryKey}-${item}-${i}`}
                className="md-property-chip md-property-chip-editable"
                title="Click to edit"
                onClick={(e) => {
                  e.stopPropagation()
                  if (editing) return
                  setDraft(item)
                  setEditIndex(i)
                  setEditing(true)
                }}
              >
                {item}
                <button
                  type="button"
                  className="md-property-chip-clear"
                  title="Delete value"
                  aria-label={`Delete ${item}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    const next = items.filter((_, idx) => idx !== i)
                    onCommit(entryKey, next.filter((v) => v !== '').join(', '), true)
                  }}
                >
                  <X className="md-property-chip-clear-icon" />
                </button>
              </span>
            )
          )}
          {editing ? (
            editIndex === null ? (
              <input
                key={`${entryKey}-add`}
                ref={listInputRef}
                type="text"
                className={pending ? 'md-property-add-input pending' : 'md-property-add-input'}
                value={draft}
                placeholder="new value"
                spellCheck={false}
                aria-label={`Value of ${entryKey}`}
                onChange={(e) => {
                  setDraft(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitListEdit()
                  }
                  if (e.key === 'Escape') {
                    setEditing(false)
                    setEditIndex(null)
                  }
                }}
                onBlur={commitListEdit}
              />
            ) : null
          ) : (
            <button
              type="button"
              className="md-property-add"
              title="Add value"
              onClick={(e) => {
                e.stopPropagation()
                startAdd()
              }}
            >
              + add
            </button>
          )}
        </div>
      </div>
    )
  }

  const scalarDisplay = (
    text: string,
    reactKey: string,
    onOpen?: (value: string) => void
  ): React.ReactNode => {
    const t = text.trim()
    if (t === '') {
      return (
        <button
          key={reactKey}
          type="button"
          className="md-property-value md-property-editable"
          title="Click to edit"
          onClick={startEditing}
        >
          <span className="md-property-empty">—</span>
        </button>
      )
    }
    if (isUrlValue(t)) {
      return (
        <a
          key={reactKey}
          className="md-property-link"
          href={t}
          title={t}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openExternal(t)
          }}
        >
          {text}
        </a>
      )
    }
    if (onOpen !== undefined) {
      return (
        <button
          key={reactKey}
          type="button"
          className="md-property-link md-property-value"
          title={t}
          onClick={(e) => {
            e.stopPropagation()
            onOpen(t)
          }}
        >
          {text}
        </button>
      )
    }
    return (
      <button
        key={reactKey}
        type="button"
        className="md-property-value md-property-editable"
        title="Click to edit"
        onClick={startEditing}
      >
        {text}
      </button>
    )
  }

  return (
    <div
      ref={rowRef}
      className={dragOver && isPdf ? 'md-property dragover' : 'md-property'}
      onClick={rowClick}
      onDragOver={(e) => {
        if (!isPdf) return
        const canDrop =
          e.dataTransfer.types.includes('application/x-rd-vault-path') ||
          e.dataTransfer.types.includes('Files')
        if (!canDrop) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dragOver) setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (!isPdf) return
        if (!e.dataTransfer.types.includes('application/x-rd-vault-path')) return
        setDragOver(false)
      }}
      onDrop={(e) => {
        if (!isPdf) return
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.types.includes('application/x-rd-vault-path')) {
          const ref = e.dataTransfer.getData('application/x-rd-vault-path')
          if (ref !== '') onCommit(entryKey, ref, false)
          return
        }
        // OS file drag (file outside the vault): store its absolute path.
        const file = e.dataTransfer.files[0]
        if (file !== undefined) {
          const absPath = window.fileBridge.getPathForFile(file)
          if (absPath !== '') onCommit(entryKey, absPath, false)
        }
      }}
    >
      <span className="md-property-key">{entryKey}</span>
      <div className="md-property-values">
        {editing && isDateKey(entryKey) ? (
          <>
            <input
              ref={dateInputRef}
              type="text"
              className={
                pending
                  ? 'md-property-input md-property-date-input pending'
                  : 'md-property-input md-property-date-input'
              }
              value={draft}
              placeholder="dd/mm/yyyy"
              spellCheck={false}
              aria-label={`Value of ${entryKey}`}
              onChange={(e) => {
                setDraft(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const iso = parseDdMmYyyy(draft)
                  if (iso !== null && iso !== toDateInputValue(serialized)) {
                    onCommit(entryKey, iso, false)
                  }
                  setEditing(false)
                  setDateRect(null)
                }
                if (e.key === 'Escape') {
                  setEditing(false)
                  setDateRect(null)
                }
              }}
            />
            {dateRect !== null && (
              <DatePicker
                value={parseDdMmYyyy(draft) ?? toDateInputValue(serialized)}
                rect={dateRect}
                onPick={(iso) => {
                  onCommit(entryKey, iso, false)
                  setEditing(false)
                  setDateRect(null)
                }}
                onClose={() => {
                  setEditing(false)
                  setDateRect(null)
                }}
              />
            )}
          </>
        ) : editing ? (
          <textarea
            ref={inputRef}
            rows={1}
            className={pending ? 'md-property-input pending' : 'md-property-input'}
            value={draft}
            spellCheck={false}
            aria-label={`Value of ${entryKey}`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                ;(e.target as HTMLTextAreaElement).blur()
              }
              if (e.key === 'Escape') {
                cancelRef.current = true
                setDraft(serialized)
                setEditing(false)
              }
            }}
            onBlur={commit}
          />
        ) : isPdf && !Array.isArray(value) ? (
          (() => {
            // Obsidian `[[value|alias]]` convention: the full path is kept as
            // the stored value, but only the file name is displayed.
            const fileName =
              serialized
                .split(/[\\/]/)
                .filter((part) => part !== '')
                .pop() ?? serialized
            return (
              <button
                type="button"
                className="md-property-link md-property-value"
                // The reference itself, for the panel's right-click menu.
                data-ref={serialized}
                title={previewOpen ? undefined : `${serialized} — hold ⌘ to preview`}
                onMouseEnter={(e) => {
                  cancelHide()
                  setHovering(true)
                  const rect = e.currentTarget.getBoundingClientRect()
                  setPreviewRect(rect)
                  if (cmdDown) openPreview(rect)
                }}
                onMouseLeave={() => {
                  setHovering(false)
                  scheduleHide()
                }}
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  onOpenPdf(serialized)
                }}
              >
                {fileName}
              </button>
            )
          })()
        ) : isDateKey(entryKey) ? (
          <>
            {scalarDisplay(
              isoToDdMmYyyy(toDateInputValue(serialized)) || serialized,
              `${entryKey}-date`
            )}
            <button
              type="button"
              className="md-property-clear"
              title="Clear date"
              aria-label="Clear date"
              onClick={(e) => {
                e.stopPropagation()
                onCommit(entryKey, '', false)
              }}
            >
              <X className="md-property-clear-icon" />
            </button>
          </>
        ) : Array.isArray(value) ? (
          value.length > 0 ? (
            value.map((item, i) =>
              isUrlValue(item) ? (
                <a
                  key={`${entryKey}-${i}`}
                  className="md-property-link"
                  href={item}
                  title={item}
                  onClick={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    openExternal(item)
                  }}
                >
                  {item}
                </a>
              ) : (
                <span key={`${entryKey}-${i}`} className="md-property-chip">
                  {item}
                </span>
              )
            )
          ) : (
            scalarDisplay('', `${entryKey}-empty`)
          )
        ) : (
          scalarDisplay(serialized, `${entryKey}-scalar`)
        )}
        {previewOpen && previewKind !== null && previewRect !== null && (
          <PdfPreviewPopover
            vaultId={vaultId}
            resolved={previewKind}
            rect={previewRect}
            onReveal={() => {
              const absPath = revealablePath(previewKind)
              if (absPath === null) return
              void window.api.vault.revealPath({ absPath }).catch((err) => {
                console.error('[properties] Failed to reveal the file:', err)
              })
            }}
            onMouseEnter={() => {
              cancelHide()
            }}
            onMouseLeave={() => {
              scheduleHide()
            }}
          />
        )}
      </div>
    </div>
  )
}

function Properties({
  data,
  pendingKey,
  onCommit,
  onOpenPdf,
  vaultId
}: {
  data: FrontmatterData
  pendingKey: string | null
  onCommit: (key: string, text: string, wasList: boolean) => void
  onOpenPdf: (ref: string) => void
  vaultId: string
}): React.JSX.Element {
  const entries = Object.entries(data)
  // Right-click on a value that points at a local file or folder — the `PDF`
  // reference, a link, or a value written as a path — gets the file tree's
  // menu on its target, as a link in the body does (`showLinkMenu`). Web
  // links and plain values keep the default.
  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    const target = e.target
    if (!(target instanceof Element)) return
    const ref = propertyContextRef(target)
    if (ref === null) return
    e.preventDefault()
    showLinkMenu(vaultId, ref)
  }
  return (
    <div className="md-properties" onContextMenu={onContextMenu}>
      {entries.map(([key, value]) => (
        <PropertyRow
          key={key}
          entryKey={key}
          value={value}
          pending={pendingKey === key}
          onCommit={onCommit}
          onOpenPdf={onOpenPdf}
          vaultId={vaultId}
        />
      ))}
    </div>
  )
}

/**
 * Markdown viewer: renders GitHub-flavored Markdown in a centered reading
 * column with an editable properties panel and an always-live WYSIWYG
 * body editor (Obsidian/Notion style): clicking the body starts editing
 * the rendered content directly, auto-saving as you type.
 *
 * Custom syntax (“data types”, e.g. Obsidian callouts) is pluggable — see
 * `markdown/dataTypes/` and `markdown/registry.tsx`. Data types may write
 * back to the file (e.g. the Q&A checkbox): this viewer registers a host
 * context (`markdown/host.ts`) and refreshes when they ask for it.
 */
export function MarkdownViewer({
  vaultId,
  relPath,
  tabId
}: MarkdownViewerProps): React.JSX.Element {
  const { openFile } = useVault()
  // Reading position across tab switches: saved on scroll, restored once the
  // note's scroll container (re)mounts and its content has laid out.
  const { scrollerRef, onScroll } = useScrollMemory(tabId)
  const [state, setState] = useState<LoadState | null>(null)
  const [version, setVersion] = useState(0)
  const reload = useCallback((): void => setVersion((v) => v + 1), [])
  // Set by `reloadBody`: the load that follows remounts the body editor, keyed
  // on the version its content came with — so the remount happens when the new
  // content is in hand, not when the reload starts (a plain `reload` keeps the
  // editor mounted: its content is fixed at mount, and data types that changed
  // the file update it themselves).
  const remountBodyRef = useRef(false)
  const reloadBody = useCallback((): void => {
    remountBodyRef.current = true
    setVersion((v) => v + 1)
  }, [])
  const [savingKey, setSavingKey] = useState<string | null>(null)
  // Persists an edited property back into the frontmatter block on disk.
  const commitProperty = useCallback(
    (key: string, text: string, wasList: boolean): void => {
      if (savingKey !== null) return
      setSavingKey(key)
      updateProperty(vaultId, relPath, key, text, wasList)
        .then((done) => {
          if (!done) {
            console.error('[properties] Failed to update the property in the file.')
            return
          }
          reload()
        })
        .catch((err) => {
          console.error('[properties] Failed to update the property:', err)
        })
        .finally(() => setSavingKey(null))
    },
    [savingKey, vaultId, relPath, reload]
  )

  // Opens a `PDF` frontmatter reference: a vault file (a PDF, or any other
  // file the reference points at) opens as a tab, a file outside the vault
  // is revealed in the OS file manager, a URL opens in the browser.
  const openPdf = async (ref: string): Promise<void> => {
    const res = await window.api.vault.resolvePdfRef({ id: vaultId, ref })
    if (!res.ok) {
      console.error('[properties] Failed to resolve the PDF reference:', res.error.message)
      return
    }
    const data = res.data
    if (data.kind === 'vault') {
      openFile(data.relPath, false)
      return
    }
    if (data.kind === 'not-pdf' && data.relPath !== undefined) {
      // A vault file that is not a PDF (a note, an image) opens as a plain
      // tab — there is no page to scroll to.
      openFile(data.relPath, false)
      return
    }
    if (data.kind === 'url') {
      void window.api.app.openExternal({ url: data.url }).catch((err) => {
        console.error('[properties] Failed to open the URL:', err)
      })
      return
    }
    const absPath = revealablePath(data)
    if (absPath !== null) {
      const reveal = await window.api.vault.revealPath({ absPath })
      if (!reveal.ok) {
        console.error('[properties] Failed to reveal the file:', reveal.error.message)
      }
      return
    }
    console.warn('[properties] PDF file not found:', ref)
  }

  useEffect(() => {
    setMarkdownHost({ vaultId, relPath, reload, reloadBody })
    return () => setMarkdownHost(null)
  }, [vaultId, relPath, reload, reloadBody])

  useEffect(() => {
    let cancelled = false
    // The body editor's key for what this load produces, settled once the load
    // completes: a new one when the load was asked for by `reloadBody` (the
    // file changed on disk — remount with the new content), else the one in
    // place (a plain reload keeps the editor mounted).
    let loadedKey: number | null = null
    const settleKey = (): void => {
      if (!remountBodyRef.current) return
      remountBodyRef.current = false
      loadedKey = version
    }
    const keyFor = (previous: LoadState | null): number =>
      loadedKey ?? (previous !== null && previous.relPath === relPath ? previous.bodyKey : 0)
    const load = async (): Promise<void> => {
      try {
        const res = await window.api.vault.readFile({ id: vaultId, relPath })
        if (cancelled) return
        if (!res.ok) {
          settleKey()
          setState((prev) => ({
            relPath,
            frontmatter: {},
            error: res.error.message,
            bodyKey: keyFor(prev)
          }))
          return
        }
        if (cancelled) return
        const raw = new TextDecoder('utf-8').decode(res.data)
        // Canonicalize `aliases`/`Categories` list syntax before parsing so
        // both keys are stored the same way in the file.
        let text = raw
        try {
          const normalized = await normalizeListSyntax(vaultId, relPath, raw)
          if (cancelled) return
          if (normalized !== null) text = normalized
        } catch (err) {
          console.error('[properties] Failed to normalize list syntax:', err)
        }
        const { data, body } = parseFrontmatter(text)
        // The body as it is on disk now is the baseline for the tree sync: a
        // change reported for this file reloads the note when the disk body
        // no longer matches what was last loaded or saved (VaultContext).
        markNoteSaved(relPath, body)
        settleKey()
        setState((prev) => ({ relPath, frontmatter: data, content: body, bodyKey: keyFor(prev) }))
      } catch (err) {
        if (cancelled) return
        settleKey()
        setState((prev) => ({
          relPath,
          frontmatter: {},
          error: err instanceof Error ? err.message : String(err),
          bodyKey: keyFor(prev)
        }))
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [vaultId, relPath, version])

  // Only show state that belongs to the file currently open — switching
  // files goes back to the loading state until the new content arrives.
  const current = state !== null && state.relPath === relPath ? state : null

  if (current === null) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-ink-soft">Loading…</div>
    )
  }

  if (current.error !== undefined) {
    return (
      <div className="flex h-full items-center justify-center px-8 text-sm text-danger">
        {current.error}
      </div>
    )
  }

  return (
    <div ref={scrollerRef} className="h-full overflow-auto" onScroll={onScroll}>
      <div className="mx-auto max-w-3xl px-8 py-10">
        <article className="md-body">
          {Object.keys(current.frontmatter).length > 0 && (
            <Properties
              data={current.frontmatter}
              pendingKey={savingKey}
              onCommit={commitProperty}
              onOpenPdf={openPdf}
              vaultId={vaultId}
            />
          )}
          <BodyEditor
            key={`${relPath}:${current.bodyKey}`}
            vaultId={vaultId}
            relPath={relPath}
            initial={current.content ?? ''}
          />
        </article>
      </div>
    </div>
  )
}
