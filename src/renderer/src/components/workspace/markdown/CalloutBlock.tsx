import { BlockNoteSchema, insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import type { BlockNoteEditor } from '@blocknote/core'
import {
  createReactBlockSpec,
  type DefaultReactSuggestionItem,
  type ReactCustomBlockFrameProps,
  type ReactCustomBlockRenderProps
} from '@blocknote/react'
import { useEffect, useRef, useState } from 'react'
import { CircleHelp, Info } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
/* eslint-disable react-hooks/refs -- The block renders through BlockNote's
   node-view framework: the title input and the nested-block slot are wired
   with callback refs passed down during render, which is exactly how the
   framework expects them to be used. */
import { CALLOUT_COLORS, CALLOUT_ICONS, CALLOUT_TITLES } from './dataTypes/callout'
import './dataTypes/callout.css'
import { QaAnswerBlockSpec, QaBlockSpec } from './QaBlock'
import { InlineMathSpec, MathBlockSpec, mathAlign, mathSource } from './MathBlock'
import { ImageBlockSpec, VideoBlockSpec } from './MediaBlock'
import { isVideoRef, mediaBlockToMarkdown, normalizeMediaBlocks, parseMediaAlt } from './media'
import { blockToMarkdown, parseMarkdownWithColors } from './colorMarks'
import { CitationInlineSpec, ReferenceLabelSpec } from './CitationInline'
import { SubscriptSpec, SuperscriptSpec } from './ScriptStyles'

/**
 * Obsidian-style callout as a custom BlockNote block.
 *
 * The block keeps its body as inline content and allows nested child blocks
 * (`children: { allow: 'blocks' }`), rendered inside the card via
 * `renderFrame`/`slotRef` — so code blocks, lists and even other callouts
 * can live inside it. Loading and saving go through a line-based markdown
 * pre-parser (`parseCalloutsFromMarkdown` / `calloutsToMarkdown`) because
 * BlockNote's own remark parser flattens blockquote children into inline
 * text; the pre-parser keeps nested blocks intact across save/load
 * round-trips and keeps the file format plain Obsidian markdown. The card
 * reuses the styles of the old reading view (`dataTypes/callout.css`).
 *
 * NOTE: `createReactBlockSpec` returns a FACTORY — the schema must receive
 * the invoked spec (`CalloutBlockSpec()`), passing the factory itself throws
 * at module load and takes the whole viewer down with it.
 */

/** All supported callout types (drives the icon picker; order = menu order). */
const CALLOUT_TYPES = Object.keys(CALLOUT_TITLES)

const calloutConfig = {
  type: 'callout',
  propSchema: {
    variant: { default: 'note' },
    title: { default: '' },
    fold: { default: 'none' }
  },
  content: 'inline',
  children: { allow: 'blocks' }
} as const

/** Schema-agnostic structural shapes the block conversions operate on. */
interface LooseInlineItem {
  type: string
  text?: string
  styles?: Record<string, unknown>
  [key: string]: unknown
}

interface LooseBlock {
  type: string
  props?: Record<string, unknown>
  content?: LooseInlineItem[]
  children?: unknown
  [key: string]: unknown
}

/** The frame: the callout card itself. BlockNote renders nested child
 * blocks (paragraphs, code blocks, lists, ...) into the slot, inside the
 * card. */
function CalloutBlockFrame(
  props: ReactCustomBlockFrameProps<typeof calloutConfig>
): React.JSX.Element {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const block = props.block
  const type = block.props.variant.toLowerCase()
  const color = CALLOUT_COLORS[type] ?? CALLOUT_COLORS.info

  // Clicking the card outside the title chip places the caret into the
  // callout's own body — otherwise an empty (or text-free) card has no
  // caret-mappable position and clicks appear to do nothing. Clicks inside a
  // nested CHILD block (not the callout's own content) are left to
  // ProseMirror; so are clicks on existing own body text, where PM maps the
  // caret precisely.
  useEffect(() => {
    const el = frameRef.current
    if (el === null) return
    const handler = (e: MouseEvent): void => {
      const target = e.target
      if (!(target instanceof Element)) return
      if (target.closest('.callout-title, .callout-icon-picker') !== null) return
      const inOwnContent = target.closest('.callout-inner') !== null
      const inChildBlock = target.closest('.bn-block-content') !== null
      if (!inOwnContent && inChildBlock) return
      const items = Array.isArray(props.block.content) ? props.block.content : []
      const bodyEmpty =
        items.length === 0 ||
        items.every(
          (item) =>
            item.type === 'text' &&
            typeof (item as { text?: string }).text === 'string' &&
            (item as { text?: string }).text === ''
        )
      if (!bodyEmpty && inOwnContent && target.closest('.bn-inline-content') !== null) {
        return
      }
      props.editor.setTextCursorPosition(props.block, 'end')
      props.editor.focus()
    }
    el.addEventListener('click', handler)
    return () => el.removeEventListener('click', handler)
  }, [props.editor, props.block])

  return (
    <div
      ref={frameRef}
      className="callout"
      data-callout={type}
      style={{ '--callout-color': color } as React.CSSProperties}
    >
      <div className="callout-body" ref={props.slotRef} />
    </div>
  )
}

/** The inner content: the title chip row and the inline body. */
function CalloutBlockView({
  block,
  editor,
  contentRef
}: ReactCustomBlockRenderProps<typeof calloutConfig>): React.JSX.Element {
  const titleRef = useRef<HTMLInputElement | null>(null)
  const iconRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const measureCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const type = block.props.variant.toLowerCase()
  const Icon: LucideIcon = CALLOUT_ICONS[type] ?? Info
  const defaultTitle = CALLOUT_TITLES[type] ?? type.charAt(0).toUpperCase() + type.slice(1)
  const title = block.props.title !== '' ? block.props.title : defaultTitle

  // The body counts as empty when its inline content is missing or holds
  // only empty text AND the callout has no nested children yet — a hint is
  // shown in that case (regardless of focus, so the caret visibly sits at
  // its start after clicking). Once a nested block exists the card is
  // visibly non-empty, so the hint goes away.
  const contentItems = Array.isArray(block.content) ? block.content : []
  const bodyEmpty =
    (block.children ?? []).length === 0 &&
    (contentItems.length === 0 ||
      contentItems.every(
        (item) =>
          item.type === 'text' &&
          typeof (item as { text?: string }).text === 'string' &&
          (item as { text?: string }).text === ''
      ))

  // Refs mirroring the picker callbacks: the native window-capture handler
  // below stops event dispatch before it ever reaches React handlers, so the
  // toggle/pick logic must be invoked from inside that handler via refs.
  // The no-deps effect keeps the callbacks fresh after every render without
  // touching refs during render itself.
  const togglePickerRef = useRef<() => void>(() => {})
  const pickVariantRef = useRef<(variant: string) => void>(() => {})
  const closePickerRef = useRef<() => void>(() => {})
  useEffect(() => {
    togglePickerRef.current = (): void => setPickerOpen((v) => !v)
    closePickerRef.current = (): void => setPickerOpen(false)
    pickVariantRef.current = (variant: string): void => {
      if (variant !== '' && variant !== block.props.variant) {
        editor.updateBlock({ id: block.id }, { props: { variant } })
      }
      setPickerOpen(false)
    }
  })

  // The title is a native <input>, deliberately NOT a contentEditable div.
  // A contentEditable inside the editor DOM participates in the document
  // selection, so focusing it fires `selectionchange` and ProseMirror's
  // document-level handler "rescues" the selection back into the note body.
  // An <input> is a separate editing host: its caret is invisible to
  // window.getSelection(), so ProseMirror never touches it.
  const autoSize = (): void => {
    const el = titleRef.current
    if (el === null) return
    if (measureCtxRef.current === null) {
      measureCtxRef.current = document.createElement('canvas').getContext('2d')
    }
    const ctx = measureCtxRef.current
    if (ctx === null) return
    const style = window.getComputedStyle(el)
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    const text = el.value === '' ? ' ' : el.value
    el.style.width = `${Math.ceil(ctx.measureText(text).width) + 2}px`
  }

  // Re-measure whenever the committed title (prop) or the typed value changes.
  useEffect(() => {
    autoSize()
  })

  // ProseMirror/BlockNote handle pointer events high up in the DOM (the
  // editor root) and map a click anywhere in a block — including the title
  // input, the icon and the picker panel — to the nearest text position, and
  // may preventDefault the mousedown so it never focuses. We stop the events
  // at the earliest possible point: a capture-phase listener on `window`.
  // stopPropagation does NOT cancel the default action, so the browser still
  // focuses the input and places the caret. Because stopped events never
  // reach React, the icon toggle and the picker selection are invoked from
  // here via the refs above. Clicks outside the header close the picker.
  useEffect(() => {
    const stop = (e: Event): void => {
      const el = titleRef.current
      const icon = iconRef.current
      const panel = panelRef.current
      const target = e.target
      if (!(target instanceof Node)) return
      if (el !== null && (target === el || el.contains(target))) {
        e.stopPropagation()
        closePickerRef.current()
        return
      }
      if (icon !== null && (target === icon || icon.contains(target))) {
        e.stopPropagation()
        if (e.type === 'click') togglePickerRef.current()
        return
      }
      if (panel !== null && (target === panel || panel.contains(target))) {
        e.stopPropagation()
        if (e.type === 'click') {
          const button = target instanceof Element ? target.closest('button[data-variant]') : null
          if (button !== null) pickVariantRef.current(button.getAttribute('data-variant') ?? '')
        }
        return
      }
      closePickerRef.current()
    }
    const types = ['mousedown', 'pointerdown', 'click', 'dblclick'] as const
    for (const evtType of types) window.addEventListener(evtType, stop, true)
    return () => {
      for (const evtType of types) window.removeEventListener(evtType, stop, true)
    }
  }, [])

  // Commits the typed title to the block prop on blur. The prop change is a
  // document transaction, so it flows through the usual onChange ->
  // debounced autosave path. When nothing changed, restore the effective
  // display (an empty prop shows the default title again).
  const commitTitle = (): void => {
    const el = titleRef.current
    if (el === null) return
    const text = el.value
    if (text !== block.props.title) {
      editor.updateBlock({ id: block.id }, { props: { title: text } })
      return
    }
    const display = block.props.title !== '' ? block.props.title : defaultTitle
    if (el.value !== display) el.value = display
    autoSize()
  }

  return (
    <div className="callout-inner">
      <div className={pickerOpen ? 'callout-title picker-open' : 'callout-title'}>
        <button
          ref={iconRef}
          type="button"
          className="callout-title-icon"
          title="Change callout type"
          aria-haspopup="listbox"
          aria-expanded={pickerOpen}
        >
          <Icon className="callout-icon shrink-0" />
        </button>
        <input
          ref={titleRef}
          className="callout-title-inner"
          type="text"
          defaultValue={title}
          spellCheck={false}
          aria-label="Callout title"
          onBlur={commitTitle}
          onKeyDown={(e) => {
            // Keep key events away from the editor's shortcuts; Enter
            // commits, Escape reverts, and neither may submit anything.
            e.stopPropagation()
            if (e.key === 'Enter' || e.key === 'Escape') {
              e.preventDefault()
              if (e.key === 'Escape') e.currentTarget.value = title
              e.currentTarget.blur()
            }
          }}
          onInput={autoSize}
        />
        {pickerOpen && (
          <div ref={panelRef} className="callout-icon-picker" role="listbox">
            {CALLOUT_TYPES.map((t) => {
              const RowIcon: LucideIcon = CALLOUT_ICONS[t] ?? Info
              const active = t === type
              return (
                <button
                  key={t}
                  type="button"
                  data-variant={t}
                  role="option"
                  aria-selected={active}
                  className={active ? 'active' : undefined}
                >
                  <RowIcon className="callout-icon shrink-0" />
                  <span>{CALLOUT_TITLES[t] ?? t}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>
      <div className="callout-content-wrap">
        <div className="callout-content" ref={contentRef} />
        {bodyEmpty && <div className="callout-placeholder">Type to add content...</div>}
      </div>
    </div>
  )
}

const CalloutBlockSpec = createReactBlockSpec(calloutConfig, {
  // Notion-style nesting: Enter in the body starts a new nested block,
  // Enter on the last empty nested block exits below the callout, and
  // Shift+Tab outdents a nested block out of it. (Lives on the
  // IMPLEMENTATION — the framework resolves it into `implementation.keyboard`;
  // the same key on the config is ignored for React block specs.)
  experimental_keyboard: {
    enter: 'into-children',
    emptyChildEnter: 'exit-at-end'
  },
  render: (props) => (
    <CalloutBlockView block={props.block} editor={props.editor} contentRef={props.contentRef} />
  ),
  renderFrame: (props) => (
    <CalloutBlockFrame block={props.block} editor={props.editor} slotRef={props.slotRef} />
  )
})

/** The note-body editor schema: BlockNote defaults plus the callout and
 * Q&A blocks (both converted by the pre-parser below), the math block (a
 * `$$` fence; see MathBlock.tsx), our own image and video blocks in place of
 * the defaults (`![caption](path)`; MediaBlock.tsx), the citation inline
 * contents — a `[^n]` footnote reference and the `[^n]:` label of a reference
 * entry; see CitationInline.tsx — the inline equation (`$x$`; MathBlock.tsx),
 * and the superscript/subscript text styles (`<sup>`/`<sub>` in the file; see
 * ScriptStyles.ts). `qaAnswer` is the divider block between a Q&A card's
 * question lines and its answer lines. */
export const bodySchema = BlockNoteSchema.create().extend({
  blockSpecs: {
    callout: CalloutBlockSpec(),
    qa: QaBlockSpec(),
    qaAnswer: QaAnswerBlockSpec(),
    math: MathBlockSpec(),
    image: ImageBlockSpec(),
    video: VideoBlockSpec()
  },
  inlineContentSpecs: {
    citation: CitationInlineSpec,
    referenceLabel: ReferenceLabelSpec,
    inlineMath: InlineMathSpec
  },
  styleSpecs: { superscript: SuperscriptSpec, subscript: SubscriptSpec }
})

// A block dropped on the lower half of a list item goes INSIDE the item, as
// in Notion — BlockNote nests dropped blocks only where the block's
// `dropsIntoChildren` says so, which out of the box is only toggle items and
// toggleable headings. (The upper half of an item still drops before it.)
for (const type of ['numberedListItem', 'bulletListItem', 'checkListItem'] as const) {
  ;(
    bodySchema.blockSpecs[type].implementation.meta as { dropsIntoChildren?: () => boolean }
  ).dropsIntoChildren = () => true
}

// Derived from the schema object's resolved schemas — the same types
// `useCreateBlockNote({ schema: bodySchema })` infers — so the editor the
// component creates is assignable to this alias.
export type BodyEditor = BlockNoteEditor<
  typeof bodySchema.blockSchema,
  typeof bodySchema.inlineContentSchema,
  typeof bodySchema.styleSchema
>

/** The `/` slash-menu item that inserts an empty callout at the cursor. */
export function calloutSlashMenuItem(editor: BodyEditor): DefaultReactSuggestionItem {
  return {
    title: 'Callout',
    badge: '> [!note]',
    aliases: ['callout', 'admonition', 'note', 'info', 'warning', 'tip', 'quote', 'obsidian'],
    group: 'Advanced',
    icon: <Info size={18} />,
    onItemClick: () => {
      insertOrUpdateBlockForSlashMenu(editor, {
        type: 'callout',
        props: { variant: 'note', title: '', fold: 'none' }
      })
    }
  }
}

/** The `/` slash-menu item that inserts an empty Q&A card at the cursor. */
export function qaSlashMenuItem(editor: BodyEditor): DefaultReactSuggestionItem {
  return {
    title: 'Q & A',
    badge: '> [!que] [ ]',
    aliases: ['question', 'qa', 'q&a', 'answer', 'flashcard', 'study'],
    group: 'Advanced',
    icon: <CircleHelp size={18} />,
    onItemClick: () => {
      insertOrUpdateBlockForSlashMenu(editor, {
        type: 'qa',
        props: { answered: false },
        // The answer section exists from the start (collapsed): the divider
        // followed by an empty first line.
        children: [{ type: 'qaAnswer' }, { type: 'paragraph' }]
      })
    }
  }
}

/** Load: parse the note body markdown line by line, promoting contiguous
 * `> [!type] Title` quote runs into callout blocks and `$$` fences into math
 * blocks. Callout lines are recursively parsed, so nested block types (code
 * blocks, lists, even other callouts) inside a callout survive save/load
 * round-trips. With `vaultId`, image and video blocks get the URL the editor
 * loads (media.ts). */
export function parseCalloutsFromMarkdown(
  editor: BodyEditor,
  markdown: string,
  vaultId?: string
): LooseBlock[] {
  const blocks = parseSegments(editor, markdown.split('\n'))
  if (vaultId !== undefined)
    normalizeMediaBlocks(blocks as unknown as Array<Record<string, unknown>>, vaultId)
  return blocks
}

const CALLOUT_LINE_RE = /^> ?/
const CALLOUT_MARKER_LINE_RE = /^\[!([A-Za-z-]+)\]([+-]?) ?(.*)$/
const FENCE_RE = /^\s*```/
/** `$$x$$` on a single line: a math block whose source is `x`. */
const MATH_LINE_RE = /^\s*\$\$(.*)\$\$\s*$/
/** A `$$` line on its own: opens or closes a math block. */
const MATH_FENCE_RE = /^\s*\$\$\s*$/
/** The text before a `$$` that closes a math block at the end of a line. */
const MATH_TAIL_RE = /^(.*)\$\$\s*$/
/** `[!ans]` at a line start (tolerating stray leading whitespace, e.g. after
 * `>  ` with two spaces), optionally followed by the first answer line. */
const ANS_MARKER_LINE_RE = /^[ \t]*\[!ans\][ \t]*(.*)$/
/** `[ ]` / `[x]` checkbox right after a `[!que]` marker (+ optional text). */
const QA_CHECKBOX_RE = /^\[([ xX])\][ \t]*(.*)$/

/** `<div align="left|center|right">`: the GitHub/Obsidian way to align a
 * block, written around a non-centered equation's fence (see
 * `mathBlockToMarkdown`) or media line (see `mediaBlockToMarkdown`). */
const ALIGN_DIV_RE = /^\s*<div align="(left|center|right)"\s*>\s*$/i
const DIV_CLOSE_RE = /^\s*<\/div>\s*$/i

/** A math block from its LaTeX (trimmed; interior line breaks stay, since
 * LaTeX reads them as spaces — row breaks are `\\` — and the source in the
 * file should stay as written) and its alignment. */
function mathBlock(latex: string, align: 'left' | 'center' | 'right' = 'center'): LooseBlock {
  return { type: 'math', props: { latex: latex.trim(), align } }
}

/** A media block from its reference (as written in the file: relative for a
 * vault file, a URL otherwise), caption, width and alignment. */
function mediaBlock(
  ref: string,
  caption: string,
  width: number,
  align: 'left' | 'center' | 'right'
): LooseBlock {
  return { type: isVideoRef(ref) ? 'video' : 'image', props: { url: ref, caption, width, align } }
}

/** Markdown with every line quoted (nested in a callout or Q&A); the blank
 * lines of a `<div align>` wrapper as bare `>`, without trailing spaces. */
function quoteMarkdown(markdown: string, quotePrefix: string): string {
  return markdown.replace(/^/gm, quotePrefix).replace(/[ \t]+$/gm, '')
}

/** Whether a block is an image or a video. */
function isMediaBlock(block: LooseBlock): boolean {
  return block.type === 'image' || block.type === 'video'
}

/** Whether a block is a list item (numbered, bullet, check or toggle). */
function isListItem(block: LooseBlock): boolean {
  return (
    block.type === 'numberedListItem' ||
    block.type === 'bulletListItem' ||
    block.type === 'checkListItem' ||
    block.type === 'toggleListItem'
  )
}

/** A placeholder bullet's line as BlockNote writes it nested under a list
 * item: the quote prefixes (inside a callout), the indentation, the marker,
 * then the sentinel. */
const MEDIA_PLACEHOLDER_RE = /^((?:> ?)*)([ \t]*)([-*+][ \t]+)⟦rd-media:(\d+)⟧[ \t]*$/

/** A copy of a block with every image/video among its descendants replaced
 * by a placeholder bullet (collected, in order, into `media`). Nested list
 * items are the one kind of child BlockNote's serializer nests and indents
 * correctly: plain media it writes outside the list, ending it. */
function withMediaPlaceholders(block: LooseBlock, media: LooseBlock[]): LooseBlock {
  if (block.children === undefined) return block
  return {
    ...block,
    children: (block.children as LooseBlock[]).map((child) => {
      if (isMediaBlock(child)) {
        media.push(child)
        return {
          type: 'bulletListItem',
          content: [{ type: 'text', text: `⟦rd-media:${media.length - 1}⟧` }]
        }
      }
      return withMediaPlaceholders(child, media)
    })
  }
}

/** A list item holding images or videos, as markdown: serialized with the
 * media as placeholder bullets (nested and indented by BlockNote), whose
 * lines are then replaced by the media's markdown at that indentation — the
 * form CommonMark and Obsidian read back as the item's children. `quotePrefix`
 * for an item nested in a callout or Q&A.
 *
 * On a reload, BlockNote nests such media under numbered and bullet items;
 * under a check item it reads the media as the item's next sibling (its
 * parser's doing), and an alignment wrapper inside a list is not read back
 * (the media comes back centered). The file itself keeps both. */
async function listItemToMarkdown(
  editor: BodyEditor,
  block: LooseBlock,
  quotePrefix = ''
): Promise<string> {
  const media: LooseBlock[] = []
  // trim: BlockNote starts a standalone item with a blank line, which quoted
  // would be a stray `>` line inside a callout.
  const serialized = (await blockToMarkdown(editor, withMediaPlaceholders(block, media))).trim()
  const markdown = quotePrefix === '' ? serialized : quoteMarkdown(serialized, quotePrefix)
  return markdown
    .split('\n')
    .map((line) => {
      const placeholder = MEDIA_PLACEHOLDER_RE.exec(line)
      if (placeholder === null) return line
      // The bullet's content column: the media takes the placeholder's place.
      const indent = `${placeholder[1]}${placeholder[2]}${' '.repeat(placeholder[3].length)}`
      const bare = placeholder[1].replace(/ $/, '')
      return mediaBlockToMarkdown(media[Number(placeholder[4])])
        .split('\n')
        .map((part) => (part === '' ? bare : `${indent}${part}`))
        .join('\n')
    })
    .join('\n')
}

/** A math block as Obsidian's display math: a `$$` fence around its source.
 * Centered is the default and the plain form; a left/right-aligned equation
 * has its fence wrapped in the `<div align="…">` GitHub and Obsidian read. */
function mathBlockToMarkdown(block: LooseBlock): string {
  const fence = `$$\n${mathSource(block).trim()}\n$$`
  const align = mathAlign(block)
  return align === 'center' ? fence : `<div align="${align}">\n\n${fence}\n\n</div>`
}

/** A `$$` fence opening at `lines[index]`: the LaTeX up to its closing line
 * (a bare `$$`, or one ending with it) and the index after that line; to the
 * end of the text when it is never closed, as Obsidian reads it. Null when
 * the line does not open a fence. */
function parseMathFence(lines: string[], index: number): { latex: string; next: number } | null {
  if (!MATH_FENCE_RE.test(lines[index])) return null
  const body: string[] = []
  let i = index + 1
  while (i < lines.length) {
    const inner = lines[i]
    const tail = MATH_TAIL_RE.exec(inner)
    const tailCloses = tail !== null && !tail[1].includes('$$')
    if (MATH_FENCE_RE.test(inner) || tailCloses) {
      if (tailCloses && tail[1].trim() !== '') body.push(tail[1])
      i += 1
      break
    }
    body.push(inner)
    i += 1
  }
  return { latex: body.join('\n'), next: i }
}

/** The equation inside a `<div align="…">` opener at `lines[index]`: the
 * fence (`$$x$$` or a `$$` block), blank lines around it allowed, then the
 * closing `</div>`. Null — the opener is plain text — when the structure
 * does not hold. */
function parseAlignedMath(
  lines: string[],
  index: number,
  align: string
): { block: LooseBlock; next: number } | null {
  let i = index + 1
  while (i < lines.length && lines[i].trim() === '') i += 1
  const single = MATH_LINE_RE.exec(lines[i] ?? '')
  let latex: string
  if (single !== null) {
    latex = single[1]
    i += 1
  } else {
    const fence = parseMathFence(lines, i)
    if (fence === null) return null
    latex = fence.latex
    i = fence.next
  }
  while (i < lines.length && lines[i].trim() === '') i += 1
  if (i >= lines.length || !DIV_CLOSE_RE.test(lines[i])) return null
  return { block: mathBlock(latex, align as 'left' | 'center' | 'right'), next: i + 1 }
}

/** A media line as the serializer writes it (`mediaToMarkdown`): the image
 * syntax alone on the line, the reference without spaces. */
const MEDIA_LINE_RE = /^!\[([^\]]*)\]\((\S+)\)\s*$/

/** The media inside a `<div align="…">` opener at `lines[index]`: its image
 * line, blank lines around it allowed, then the closing `</div>`. Null — the
 * opener is plain text — when the structure does not hold. */
function parseAlignedMedia(
  lines: string[],
  index: number,
  align: string
): { block: LooseBlock; next: number } | null {
  let i = index + 1
  while (i < lines.length && lines[i].trim() === '') i += 1
  const media = MEDIA_LINE_RE.exec(lines[i] ?? '')
  if (media === null) return null
  const { caption, width } = parseMediaAlt(media[1])
  i += 1
  while (i < lines.length && lines[i].trim() === '') i += 1
  if (i >= lines.length || !DIV_CLOSE_RE.test(lines[i])) return null
  return {
    block: mediaBlock(media[2], caption, width, align as 'left' | 'center' | 'right'),
    next: i + 1
  }
}

function parseSegments(editor: BodyEditor, lines: string[]): LooseBlock[] {
  const blocks: LooseBlock[] = []
  let plain: string[] = []
  let inFence = false

  const flushPlain = (): void => {
    const markdown = plain.join('\n')
    plain = []
    if (markdown.trim() === '') return
    blocks.push(...(parseMarkdownWithColors(editor, markdown) as unknown as LooseBlock[]))
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      plain.push(line)
      index += 1
      continue
    }
    if (inFence) {
      plain.push(line)
      index += 1
      continue
    }
    // Display math: `$$x$$` on one line, or a `$$` line up to the next `$$`
    // (a bare line, or one ending with it). To the end of the text when it
    // is never closed, as Obsidian reads it. A `<div align="…">` around the
    // fence — or around a media line — sets the alignment; any other such
    // div is plain text.
    const mathLine = MATH_LINE_RE.exec(line)
    if (mathLine !== null) {
      flushPlain()
      blocks.push(mathBlock(mathLine[1]))
      index += 1
      continue
    }
    const divAlign = ALIGN_DIV_RE.exec(line)
    if (divAlign !== null) {
      const align = divAlign[1].toLowerCase()
      const aligned =
        parseAlignedMath(lines, index, align) ?? parseAlignedMedia(lines, index, align)
      if (aligned !== null) {
        flushPlain()
        blocks.push(aligned.block)
        index = aligned.next
        continue
      }
    }
    if (MATH_FENCE_RE.test(line)) {
      flushPlain()
      const fence = parseMathFence(lines, index)
      if (fence !== null) {
        blocks.push(mathBlock(fence.latex))
        index = fence.next
        continue
      }
      // Not reached: the line opens a fence.
      index += 1
      continue
    }
    if (CALLOUT_LINE_RE.test(line)) {
      flushPlain()
      const quoteLines: string[] = []
      while (index < lines.length && CALLOUT_LINE_RE.test(lines[index])) {
        quoteLines.push(lines[index].replace(CALLOUT_LINE_RE, ''))
        index += 1
      }
      const match = CALLOUT_MARKER_LINE_RE.exec(quoteLines[0] ?? '')
      if (match === null) {
        // Answer marker with stray leading whitespace (`>  [!ans]`): the
        // quote run continues the previous question's answer.
        const ansOnly = ANS_MARKER_LINE_RE.exec(quoteLines[0] ?? '')
        const previous = blocks[blocks.length - 1]
        if (ansOnly !== null && previous !== undefined && previous.type === 'qa') {
          previous.children = [
            ...((previous.children as LooseBlock[] | undefined) ?? []),
            ...parseSegments(editor, [ansOnly[1], ...quoteLines.slice(1)])
          ]
          continue
        }
        // A plain quote without a callout marker: keep it as a quote block.
        blocks.push(
          ...(parseMarkdownWithColors(
            editor,
            quoteLines.map((quoteLine) => `> ${quoteLine}`).join('\n')
          ) as unknown as LooseBlock[])
        )
        continue
      }
      const variant = match[1].toLowerCase()
      const fold = match[2] === '+' ? 'open' : match[2] === '-' ? 'closed' : 'none'
      const title = match[3].trim()

      // Q&A: `> [!que] [ ]` / `[x]` opens a question. Lines up to the
      // `[!ans]` marker are the question; the rest, the answer (children).
      if (variant === 'que') {
        const checkbox = QA_CHECKBOX_RE.exec(match[3])
        if (checkbox !== null) {
          blocks.push(parseQa(editor, checkbox[1] !== ' ', [checkbox[2], ...quoteLines.slice(1)]))
          continue
        }
      }
      // Blank-line layout: an `[!ans]` blockquote following a question (a
      // blank line splits the two into separate quote runs) carries that
      // question's answer — append it instead of a standalone block.
      if (variant === 'ans') {
        const previous = blocks[blocks.length - 1]
        if (previous !== undefined && previous.type === 'qa') {
          previous.children = [
            ...((previous.children as LooseBlock[] | undefined) ?? []),
            ...parseSegments(editor, [match[3], ...quoteLines.slice(1)])
          ]
          continue
        }
      }

      // First inner paragraph = the callout's body text; any further inner
      // blocks = nested children.
      const inner = parseSegments(editor, quoteLines.slice(1))
      let content: LooseInlineItem[] = []
      let children: LooseBlock[] = inner
      if (inner.length > 0 && inner[0].type === 'paragraph') {
        content = (inner[0].content ?? []) as LooseInlineItem[]
        children = inner.slice(1)
      }
      blocks.push({ type: 'callout', props: { variant, title, fold }, content, children })
      continue
    }
    plain.push(line)
    index += 1
  }
  flushPlain()
  return blocks
}

/** A paragraph with no text (only empty text items). */
function isEmptyParagraph(block: LooseBlock): boolean {
  if (block.type !== 'paragraph') return false
  const items = Array.isArray(block.content) ? block.content : []
  return (
    items.length === 0 || items.every((item) => item.type === 'text' && (item.text ?? '') === '')
  )
}

/**
 * Build a `qa` block from its quote lines (the marker line's remainder
 * first). Lines up to the `[!ans]` marker are the question: its first block
 * becomes the card's own inline content, any further blocks nested question
 * lines (like a callout's children). The lines after the marker are the
 * answer — nested blocks after a `qaAnswer` divider block (which renders the
 * "Show / Hide answer" row between the two sections).
 */
function parseQa(editor: BodyEditor, answered: boolean, lines: string[]): LooseBlock {
  const ansIndex = lines.findIndex((line) => ANS_MARKER_LINE_RE.test(line))
  const questionLines = ansIndex === -1 ? lines : lines.slice(0, ansIndex)
  const answerLines =
    ansIndex === -1
      ? []
      : [lines[ansIndex].replace(ANS_MARKER_LINE_RE, '$1'), ...lines.slice(ansIndex + 1)]
  const questionBlocks = parseSegments(editor, questionLines)
  const first = questionBlocks[0]
  const content: LooseInlineItem[] =
    first !== undefined && first.type === 'paragraph'
      ? ((first.content ?? []) as LooseInlineItem[])
      : []
  const questionChildren =
    first !== undefined && first.type === 'paragraph' ? questionBlocks.slice(1) : questionBlocks
  const answerBlocks = ansIndex === -1 ? [] : parseSegments(editor, answerLines)
  return {
    type: 'qa',
    props: { answered },
    content,
    // Every card has an answer section: the divider followed by at least one
    // line — an empty one when the file has no answer yet.
    children: [
      ...questionChildren,
      { type: 'qaAnswer' },
      ...(answerBlocks.length > 0 ? answerBlocks : [{ type: 'paragraph' }])
    ]
  }
}

/** Save: serialize the note body to markdown. Callout blocks become
 * `> [!type] Title` quotes and Q&A blocks `> [!que] [ ]` / `> [!ans]` quotes;
 * their own body and each nested child block are separated by blank `>`
 * lines so the block boundaries survive a reload (consecutive `> ` lines
 * would otherwise merge into one paragraph). Nested callouts/Q&As become
 * `>> [!type]` quotes, Obsidian style. Math blocks become `$$` fences and
 * media `![caption|W](path)` lines, a left/right-aligned one inside a
 * `<div align="…">` wrapper. A list item's media children are written
 * indented under it (see `listItemToMarkdown`). Every other
 * block goes through `blockToMarkdown` so colored text runs survive the
 * lossy serializer. */
export async function calloutsToMarkdown(editor: BodyEditor): Promise<string> {
  const parts: string[] = []
  // Consecutive top-level numbered items form one list; serialized one by
  // one, each would come out as `1.`, so the marker is renumbered by place.
  let ordinal = 0
  for (const block of editor.document as unknown as LooseBlock[]) {
    // A stray divider (outside a Q&A card) has no markdown of its own.
    if (block.type === 'qaAnswer') continue
    if (block.type === 'callout') {
      parts.push(await calloutBlockToMarkdown(editor, block))
    } else if (block.type === 'qa') {
      parts.push(await qaBlockToMarkdown(editor, block))
    } else if (block.type === 'math') {
      parts.push(mathBlockToMarkdown(block))
    } else if (block.type === 'image' || block.type === 'video') {
      parts.push(mediaBlockToMarkdown(block))
    } else if (isListItem(block)) {
      // BlockNote would write the item's media children outside the list.
      const markdown = await listItemToMarkdown(editor, block)
      parts.push(
        block.type === 'numberedListItem' ? markdown.replace(/^\d+\./, `${++ordinal}.`) : markdown
      )
    } else {
      parts.push(await blockToMarkdown(editor, block))
    }
    // Anything else ends the numbered run: the next list starts over at 1.
    if (block.type !== 'numberedListItem') ordinal = 0
  }
  return parts.join('\n\n')
}

async function calloutBlockToMarkdown(
  editor: BodyEditor,
  block: LooseBlock,
  quotePrefix = ''
): Promise<string> {
  const variant = typeof block.props?.variant === 'string' ? block.props.variant : 'note'
  const title = typeof block.props?.title === 'string' ? block.props.title : ''
  const fold = typeof block.props?.fold === 'string' ? block.props.fold : 'none'
  const foldChar = fold === 'open' ? '+' : fold === 'closed' ? '-' : ''
  const marker = `[!${variant}]${foldChar}${title !== '' ? ` ${title}` : ''}`

  const lines: string[] = [`${quotePrefix}> ${marker}`]

  // The callout's own inline content (body text) first, serialized as a
  // plain quote block (custom block types don't have serializers).
  const own = {
    type: 'quote',
    props: { backgroundColor: 'default', textColor: 'default' },
    content: block.content ?? []
  }
  // trimEnd: the serializer appends a trailing newline that would break the
  // quote (an empty line ends a callout) on the next load.
  const ownMarkdown = (await blockToMarkdown(editor, own)).trimEnd()
  if (ownMarkdown !== '') {
    lines.push(...ownMarkdown.split('\n').map((line) => `${quotePrefix}${line}`))
  }

  // Nested child blocks, each quoted line by line and separated by a blank
  // quote line so paragraphs stay distinct blocks on reload.
  const children = (block.children ?? []) as LooseBlock[]
  if (children.length > 0) {
    if (ownMarkdown !== '') lines.push(`${quotePrefix}>`)
    for (const child of children) {
      lines.push(await childToMarkdown(editor, child, `${quotePrefix}> `))
      lines.push(`${quotePrefix}>`)
    }
    lines.pop()
  }

  return lines.join('\n')
}

/** One nested child block as quoted markdown. Callouts and Q&A blocks recurse
 * (deeper quote prefix, Obsidian style); any other block goes through
 * BlockNote's serializer with every line quoted. */
async function childToMarkdown(
  editor: BodyEditor,
  child: LooseBlock,
  quotePrefix: string
): Promise<string> {
  if (child.type === 'qa') return qaBlockToMarkdown(editor, child, quotePrefix)
  if (child.type === 'callout') return calloutBlockToMarkdown(editor, child, quotePrefix)
  // An image or a video: `![caption|W](path)` (and alignment wrapper), every
  // line quoted.
  if (child.type === 'image' || child.type === 'video') {
    return quoteMarkdown(mediaBlockToMarkdown(child), quotePrefix)
  }
  // A math block: its `$$` fence (and alignment wrapper), every line quoted;
  // the wrapper's blank lines as bare `>`, without trailing spaces.
  if (child.type === 'math') return quoteMarkdown(mathBlockToMarkdown(child), quotePrefix)
  // A list item: its media children nest inside it, as at the top level.
  if (isListItem(child)) return listItemToMarkdown(editor, child, quotePrefix)
  // A stray divider (outside a Q&A card) has no markdown of its own.
  if (child.type === 'qaAnswer') return quotePrefix.trimEnd()
  // trimEnd: the serializer's trailing newline would otherwise become a
  // stray `> ` line after every child block.
  const markdown = (await blockToMarkdown(editor, child)).trimEnd()
  return markdown === '' ? quotePrefix.trimEnd() : markdown.replace(/^/gm, quotePrefix)
}

/** Save: a Q&A block as the `> [!que] [ ]` question quote (its own line, then
 * each further question line) followed by the `> [!ans]` answer quote — the
 * format the reading view (`dataTypes/qa`) renders. Question and answer lines
 * are the nested children, split at the `qaAnswer` divider; without a divider
 * there is no answer yet and no marker is written. */
async function qaBlockToMarkdown(
  editor: BodyEditor,
  block: LooseBlock,
  quotePrefix = ''
): Promise<string> {
  const answered = block.props?.answered === true
  const lines: string[] = [`${quotePrefix}> [!que] ${answered ? '[x]' : '[ ]'}`]

  const own = {
    type: 'quote',
    props: { backgroundColor: 'default', textColor: 'default' },
    content: block.content ?? []
  }
  const ownMarkdown = (await blockToMarkdown(editor, own)).trimEnd()
  if (ownMarkdown !== '') {
    lines.push(...ownMarkdown.split('\n').map((line) => `${quotePrefix}${line}`))
  }

  const children = (block.children ?? []) as LooseBlock[]
  const dividerAt = children.findIndex((child) => child.type === 'qaAnswer')
  const questionChildren = dividerAt === -1 ? children : children.slice(0, dividerAt)
  const answerChildren = dividerAt === -1 ? [] : children.slice(dividerAt + 1)
  // Further question lines (blocks after the card's own line), each separated
  // by a blank quote line so they stay distinct blocks on reload.
  if (questionChildren.length > 0) {
    if (ownMarkdown !== '') lines.push(`${quotePrefix}>`)
    for (const child of questionChildren) {
      lines.push(await childToMarkdown(editor, child, `${quotePrefix}> `))
      lines.push(`${quotePrefix}>`)
    }
    lines.pop()
  }
  // The answer: the blocks after the divider, under the `[!ans]` marker. When
  // every answer line is empty only the bare marker is written (the parser
  // re-creates the empty first line on load), so a fresh card does not gain
  // trailing blank quote lines.
  if (dividerAt !== -1) {
    lines.push(`${quotePrefix}> [!ans]`)
    const hasContent = answerChildren.some((child) => !isEmptyParagraph(child))
    if (hasContent) {
      for (const child of answerChildren) {
        lines.push(await childToMarkdown(editor, child, `${quotePrefix}> `))
        lines.push(`${quotePrefix}>`)
      }
      lines.pop()
    }
  }

  return lines.join('\n')
}
