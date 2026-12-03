import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import {
  createReactBlockSpec,
  createReactInlineContentSpec,
  InlineContentWrapper,
  type DefaultReactSuggestionItem,
  type ReactCustomBlockRenderProps
} from '@blocknote/react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { AlignCenter, AlignLeft, AlignRight, Sigma, SquareSigma } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BodyEditor } from './CalloutBlock'

/**
 * Math in the note body, rendered with KaTeX and edited in a popup LaTeX
 * input, in the manner of Notion's equations:
 *
 * - A block equation (`math`; `$$…$$` in the file) is its own line, centered
 *   by default — or aligned left/right from its input's footer, which the
 *   file records as a `<div align="…">` around the fence.
 * - An inline equation (`inlineMath`; `$x$` in the file) flows with the text
 *   around it, at the text's size.
 *
 * Both show the RENDERED equation; the LaTeX source is a prop, edited in a
 * popup "equation input" that opens on click and updates the equation live
 * (Notion's behaviour). The input is a plain <textarea> outside the editor
 * DOM, a separate editing host ProseMirror's selection handling never sees.
 * A source that does not parse (yet) is shown as the raw text until it does.
 *
 * The file forms are Obsidian's: display math for blocks (pre-parser in
 * CalloutBlock.tsx) and `$x$` for inline math (rewritten to a marker by
 * `expandHighlightSyntax`, written back by `blockToMarkdown`; colorMarks.ts).
 * New inline equations: `/inline equation`, or typed `$x$`, which turns into
 * one on the closing `$` (`handleInlineMathInput`).
 */

const mathConfig = {
  type: 'math',
  propSchema: {
    latex: { default: '' },
    /** Horizontal placement of the equation on its line. */
    align: { default: 'center', values: ['left', 'center', 'right'] }
  },
  content: 'none'
} as const

type MathAlign = (typeof mathConfig)['propSchema']['align']['values'][number]
const MATH_ALIGNS: readonly MathAlign[] = ['left', 'center', 'right']

/** The LaTeX source of a math block. */
export function mathSource(block: { props?: { latex?: unknown } }): string {
  const latex = block.props?.latex
  return typeof latex === 'string' ? latex : ''
}

/** A math block's alignment, `center` when it is none of the three. */
export function mathAlign(block: { props?: { align?: unknown } }): MathAlign {
  const align = block.props?.align
  return typeof align === 'string' && (MATH_ALIGNS as readonly string[]).includes(align)
    ? (align as MathAlign)
    : 'center'
}

/** Rendered equation HTML, or null when the source does not parse (yet).
 * Display mode centers a block equation on its own line; inline mode (an
 * equation inside a line of text) flows with the text at its size. */
function renderLatex(source: string, display = true): string | null {
  try {
    return katex.renderToString(source, {
      displayMode: display,
      throwOnError: true,
      // Plain-text characters in math mode (a CJK glyph, an ellipsis) are
      // not worth a console warning per keystroke.
      strict: 'ignore',
      trust: false
    })
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Inline math: `$x^2$` inside a line of text
// ---------------------------------------------------------------------------

const inlineMathConfig = {
  type: 'inlineMath',
  propSchema: { latex: { default: '' } },
  content: 'none'
} as const

/** Inline math in the file: a single `$`, content without a bare `$` or a
 * line break (a backslash always travels with the character it escapes, so
 * `\$` is a literal `$`), a `$` that hugs the last character — so `$$`
 * display math and prices (`$5 and $6`) stay text. Not applied in code,
 * see `expandHighlightSyntax`. */
export const INLINE_MATH_RE = /(?<![$\\])\$(?![\s$])((?:[^$\\\n]|\\[\s\S])+?)(?<!\s)\$(?!\$)/g

/** The latex of an inline math match, with its escaped `\$` as `$`. */
export function inlineMathLatex(match: string): string {
  return match.replace(/\\\$/g, '$')
}

/** The marker the pre-parser emits in place of `$x$`; `InlineMathSpec`
 * parses it back into the inline node (as `citationHtml` does for `[^n]`). */
export function inlineMathHtml(latex: string): string {
  const attr = latex
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return `<span data-rd-inline-math="${attr}"></span>`
}

/** Set before an empty inline equation is inserted (the slash menu, the
 * toolbar button, a bare caret), so the instance that mounts opens its
 * input right away. */
let openNextInline = false

/**
 * Notion's text shortcut: typing `$x$` turns into an inline equation as soon
 * as the closing `$` is typed. Runs on that keydown, before the editor's own
 * handlers: the text from the latest unmatched `$` on the line up to the
 * caret becomes the LaTeX of a new inline equation replacing it. Returns
 * false — the `$` is typed normally — when the key is not a plain `$`, or
 * there is no opening `$` to pair with (an escaped `\$`, a `$$`, or an
 * opening followed by nothing, by another `$`, or by an inline node).
 */
export function handleInlineMathInput(editor: BodyEditor, e: KeyboardEvent): boolean {
  if (e.key !== '$' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false
  const nodeType = editor.pmSchema.nodes.inlineMath
  if (nodeType === undefined) return false
  const { from, $from } = editor.prosemirrorView.state.selection
  if (!$from.parent.isTextblock) return false
  // The line's text up to the caret, each inline node as one placeholder.
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
  const open = before.lastIndexOf('$')
  if (open === -1) return false
  if (open > 0 && (before[open - 1] === '\\' || before[open - 1] === '$')) return false
  const body = before.slice(open + 1)
  if (body === '' || /[$\n\ufffc]/.test(body)) return false
  e.preventDefault()
  editor.transact((tr) => {
    tr.replaceWith(from - body.length - 1, from, nodeType.create({ latex: body }))
    tr.scrollIntoView()
  })
  return true
}

/** The selected text as the LaTeX of a future inline equation: '' for a
 * collapsed caret, null when the selection is not inside one text block. */
export function selectionLatex(editor: BodyEditor): string | null {
  const { from, to, $from, $to } = editor.prosemirrorView.state.selection
  if (!$from.parent.isTextblock || !$from.sameParent($to)) return null
  if (from === to) return ''
  const text = editor.prosemirrorView.state.doc.textBetween(from, to, undefined, ' ').trim()
  // A selection that already reads as `$x$` yields `x`, not `$x$`.
  return /^\$[\s\S]+\$$/.test(text) && !text.startsWith('$$') && !text.endsWith('$$')
    ? text.slice(1, -1).trim()
    : text
}

/**
 * The formatting toolbar's "inline equation" button (Notion's √x): the
 * selected text becomes the LaTeX of an inline equation replacing it, the
 * caret landing right after. A collapsed caret gets an empty equation whose
 * input opens at once. False — nothing happens — when the selection is not
 * inside a single text block.
 */
export function makeInlineEquation(editor: BodyEditor): boolean {
  const latex = selectionLatex(editor)
  if (latex === null) return false
  if (latex === '') openNextInline = true
  editor.insertInlineContent([{ type: 'inlineMath', props: { latex } }], { updateSelection: true })
  return true
}

function InlineMathView({
  inlineContent,
  editor,
  update
}: {
  inlineContent: { props: { latex: string } }
  editor: { focus(): void }
  update: (next: { type: 'inlineMath'; props: { latex: string } }) => void
}): React.JSX.Element {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const latex = inlineContent.props.latex
  const [open, setOpen] = useState(() => {
    if (!openNextInline) return false
    openNextInline = false
    return true
  })
  const html = useMemo(() => (latex.trim() === '' ? null : renderLatex(latex, false)), [latex])

  return (
    // The wrapper carries `data-inline-content-type` and the props, so the
    // node survives copy/paste and HTML serialization inside the editor.
    <InlineContentWrapper
      inlineContentType="inlineMath"
      inlineContentProps={inlineContent.props}
      propSchema={inlineMathConfig.propSchema}
    >
      <span
        ref={wrapRef}
        className="rd-imath"
        onClick={(e) => {
          // The click must not move the caret into the surrounding text.
          e.preventDefault()
          e.stopPropagation()
          setOpen(true)
        }}
      >
        {latex.trim() === '' ? (
          <span className="rd-imath-empty">fx</span>
        ) : html === null ? (
          // Not valid LaTeX (yet): the source itself, until it parses.
          <span className="rd-imath-raw">${latex}$</span>
        ) : (
          <span dangerouslySetInnerHTML={{ __html: html }} />
        )}
        {/* Inside the span: the wrapper takes one child. The input portals
            to <body> anyway. */}
        {open && (
          <MathEditor
            initial={latex}
            anchorRef={wrapRef}
            singleLine
            onChange={(value) => update({ type: 'inlineMath', props: { latex: value } })}
            onClose={() => {
              setOpen(false)
              editor.focus()
            }}
          />
        )}
      </span>
    </InlineContentWrapper>
  )
}

export const InlineMathSpec = createReactInlineContentSpec(inlineMathConfig, {
  render: (props) => (
    <InlineMathView
      inlineContent={props.inlineContent}
      editor={props.editor}
      update={props.updateInlineContent}
    />
  ),
  parse: (el) =>
    el.hasAttribute('data-rd-inline-math')
      ? { latex: el.getAttribute('data-rd-inline-math') ?? '' }
      : undefined
})

/** The `/` slash-menu item that inserts an inline equation at the caret, its
 * LaTeX input open and focused. */
export function inlineMathSlashMenuItem(editor: BodyEditor): DefaultReactSuggestionItem {
  return {
    title: 'Inline equation',
    badge: '$…$',
    aliases: ['inline math', 'inline equation', 'inline latex', 'formula', 'tex'],
    group: 'Advanced',
    icon: <SquareSigma size={18} />,
    onItemClick: () => {
      openNextInline = true
      editor.insertInlineContent([{ type: 'inlineMath', props: { latex: '' } }])
    }
  }
}

/** Blocks the slash menu just inserted: their input opens as soon as they
 * mount, so typing follows the `/math` at once. */
const openOnMount = new Set<string>()

/** Rough height of the input, for choosing below or above the block. */
const EDITOR_HEIGHT = 240
/** Space between the block and its input. */
const GAP = 6

/**
 * The LaTeX input: a popup under the block (above it when the block sits
 * low in the window), with the source in a textarea and a Done button. A
 * block equation also gets its alignment (left / center / right) in the
 * footer. Portaled to `<body>` and positioned `fixed` from the block's
 * bounding box; it follows the block on scroll and resize, and re-measures
 * after each render since the equation's height changes while typing. A
 * transparent backdrop closes it on any click outside; Escape and
 * ⌘/Ctrl+Enter close it too.
 */
function MathEditor({
  initial,
  anchorRef,
  onChange,
  onClose,
  singleLine = false,
  align,
  onAlign
}: {
  initial: string
  anchorRef: React.RefObject<HTMLElement | null>
  onChange: (latex: string) => void
  onClose: () => void
  /** An inline equation is one line in the file: Enter closes instead of
   * breaking the line. */
  singleLine?: boolean
  /** The block's alignment and how to change it; absent for an inline equation. */
  align?: MathAlign
  onAlign?: (align: MathAlign) => void
}): React.JSX.Element {
  const [value, setValue] = useState(singleLine ? initial.replace(/\s*\n\s*/g, ' ') : initial)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const rectRef = useRef<DOMRect | null>(null)
  const measure = useCallback((): void => {
    const next = anchorRef.current?.getBoundingClientRect() ?? null
    const prev = rectRef.current
    const same =
      next !== null &&
      prev !== null &&
      next.top === prev.top &&
      next.left === prev.left &&
      next.width === prev.width &&
      next.height === prev.height
    if (same) return
    rectRef.current = next
    setRect(next)
  }, [anchorRef])

  useEffect(() => {
    measure()
    // Capture phase: the editor scrolls inside its own container.
    window.addEventListener('scroll', measure, true)
    window.addEventListener('resize', measure)
    return () => {
      window.removeEventListener('scroll', measure, true)
      window.removeEventListener('resize', measure)
    }
  }, [measure])
  // After every render, since the equation's height changes while typing;
  // only the comparison in `measure` keeps this from looping.
  useEffect(() => {
    measure()
  })

  /** As tall as its text, within limits. */
  const autosize = useCallback((el: HTMLTextAreaElement): void => {
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [])

  // The input opens focused, the caret at the end of the source. BlockNote
  // focuses the editor right after inserting the block this input belongs to
  // (the `/math` item), which steals the focus again — so it is taken back
  // once that call has returned.
  useEffect(() => {
    const el = areaRef.current
    if (el === null) return
    const focus = (): void => {
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }
    focus()
    autosize(el)
    const timer = window.setTimeout(() => {
      if (el.isConnected && document.activeElement !== el) focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [autosize])

  const width =
    rect === null ? 360 : Math.max(320, Math.min(rect.width, 720, window.innerWidth - 16))
  const left = rect === null ? 8 : Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
  // Under the block when the input fits there, else over it.
  const below =
    rect === null || rect.bottom + EDITOR_HEIGHT <= window.innerHeight || rect.top < EDITOR_HEIGHT
  const style: React.CSSProperties =
    rect === null
      ? { left, width, visibility: 'hidden' }
      : below
        ? { left, width, top: rect.bottom + GAP }
        : { left, width, bottom: window.innerHeight - rect.top + GAP }

  // The popup lives in a portal, but React events still bubble up the
  // component tree to the block's own click handler — stop them here.
  const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

  return createPortal(
    <>
      <div
        className="rd-math-backdrop"
        onMouseDown={(e) => {
          stop(e)
          onClose()
        }}
        onClick={stop}
      />
      <div className="rd-math-editor" style={style} onMouseDown={stop} onClick={stop}>
        <textarea
          ref={areaRef}
          className="rd-math-input"
          value={value}
          spellCheck={false}
          aria-label="LaTeX source"
          onChange={(e) => {
            setValue(e.target.value)
            onChange(e.target.value)
            autosize(e.target)
          }}
          onKeyDown={(e) => {
            // Keep the editor's shortcuts out of the input: Escape and
            // ⌘/Ctrl+Enter close; Enter is a line break in the source, except
            // for an inline equation (one line in the file), where it closes.
            e.stopPropagation()
            if (
              e.key === 'Escape' ||
              (e.key === 'Enter' && (singleLine || e.metaKey || e.ctrlKey))
            ) {
              e.preventDefault()
              onClose()
            }
          }}
        />
        <div className="rd-math-editor-footer">
          <span className="rd-math-hint">LaTeX · Esc to close</span>
          <div className="rd-math-editor-actions">
            {align !== undefined && onAlign !== undefined && (
              <div className="rd-math-align" role="radiogroup" aria-label="Equation alignment">
                {MATH_ALIGNS.map((option) => {
                  const Icon =
                    option === 'left' ? AlignLeft : option === 'center' ? AlignCenter : AlignRight
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={align === option}
                      title={`Align ${option}`}
                      className={
                        align === option ? 'rd-math-align-btn active' : 'rd-math-align-btn'
                      }
                      onClick={() => onAlign(option)}
                    >
                      <Icon size={16} />
                    </button>
                  )
                })}
              </div>
            )}
            <button type="button" className="rd-math-done" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </>,
    document.body
  )
}

function MathBlockView({
  block,
  editor
}: ReactCustomBlockRenderProps<typeof mathConfig>): React.JSX.Element {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const latex = mathSource(block)
  const align = mathAlign(block)
  const html = useMemo(() => renderLatex(latex), [latex])
  // A block the slash menu just inserted opens its input right away.
  const [open, setOpen] = useState(() => openOnMount.delete(block.id))

  const close = useCallback((): void => {
    setOpen(false)
    // Back to the note, so Enter below the block and the other shortcuts work.
    editor.focus()
  }, [editor])

  return (
    // `data-align` drives the placement (main.css): the equation's flex row
    // and the placeholder/raw text.
    <div ref={wrapRef} className="rd-math" data-align={align} onClick={() => setOpen(true)}>
      {latex.trim() === '' ? (
        // Notion shows an empty equation as a gray placeholder.
        <div className="rd-math-placeholder">Empty equation</div>
      ) : html === null ? (
        // Not valid LaTeX (yet): the source itself, until it parses.
        <div className="rd-math-raw">{latex}</div>
      ) : (
        <div className="rd-math-eqn" dangerouslySetInnerHTML={{ __html: html }} />
      )}
      {open && (
        <MathEditor
          initial={latex}
          anchorRef={wrapRef}
          align={align}
          onAlign={(next) => editor.updateBlock({ id: block.id }, { props: { align: next } })}
          onChange={(value) => editor.updateBlock({ id: block.id }, { props: { latex: value } })}
          onClose={close}
        />
      )}
    </div>
  )
}

export const MathBlockSpec = createReactBlockSpec(mathConfig, {
  render: (props) => <MathBlockView block={props.block} editor={props.editor} />
})

/** The `/` slash-menu item that inserts a math block at the cursor, its
 * LaTeX input open and focused. */
export function mathSlashMenuItem(editor: BodyEditor): DefaultReactSuggestionItem {
  return {
    title: 'Math',
    badge: '$$',
    aliases: ['math', 'latex', 'equation', 'formula', 'tex', 'katex'],
    group: 'Advanced',
    icon: <Sigma size={18} />,
    onItemClick: () => {
      const inserted = insertOrUpdateBlockForSlashMenu(editor, { type: 'math' })
      openOnMount.add(inserted.id)
    }
  }
}
