import {
  createReactBlockSpec,
  type ReactCustomBlockFrameProps,
  type ReactCustomBlockRenderProps,
  useEditorChange,
  useEditorSelectionChange
} from '@blocknote/react'
import { ChevronDown, Circle, CircleCheck, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
/* eslint-disable react-hooks/refs -- The blocks render through BlockNote's
   node-view framework: its props objects carry the slot/content callback
   refs (`slotRef`, `contentRef`) which are passed down during render exactly
   as the framework expects, and the compiler's refs rule taints everything
   derived from those props objects (block, editor) as a result. */
import './dataTypes/qa.css'

/**
 * Q&A card as custom BlockNote blocks.
 *
 * `qa` keeps its FIRST question line as inline content and everything else
 * as nested child blocks, laid out like a callout: further question lines,
 * then a `qaAnswer` divider block (which renders the "Show / Hide answer"
 * row), then the answer lines. Every card has the section from the moment it
 * is spawned — collapsed, with an empty first line — and it always keeps at
 * least one line. Every question line and answer line is a real block, so
 * lists, code blocks, nested callouts, ... work in both sections.
 *
 * Loading and saving go through the line-based markdown pre-parser in
 * `CalloutBlock.tsx` (`> [!que] [ ]` / `> [!ans]` quotes).
 *
 * NOTE: `createReactBlockSpec` returns a FACTORY — the schema must receive
 * the invoked spec (`QaBlockSpec()`).
 */

const qaConfig = {
  type: 'qa',
  propSchema: {
    answered: { default: false }
  },
  content: 'inline',
  children: { allow: 'blocks' }
} as const

/** The divider between question lines and answer lines; renders the toggle row. */
const qaAnswerConfig = {
  type: 'qaAnswer',
  propSchema: {},
  content: 'none'
} as const

type QaEditor = ReactCustomBlockFrameProps<typeof qaConfig>['editor']

/** Schema-agnostic block shape the cross-block helpers operate on. */
export interface QaBlockLike {
  id: string
  type: string
  content?: Array<{ type?: string; text?: string }>
  children?: QaBlockLike[]
}

/** Minimal editor surface the helpers need — any schema containing these
 * blocks satisfies it (the config-derived editor types know one block each). */
export interface QaEditorLike {
  document: unknown
  getTextCursorPosition(): { block: { id: string } }
  setTextCursorPosition(id: string, pos: 'start' | 'end'): void
  insertBlocks(
    blocks: Array<{ type: string }>,
    reference: QaBlockLike,
    placement: 'first-child' | 'after' | 'last-child'
  ): Array<{ id: string }>
  removeBlocks(ids: string[]): void
}

/**
 * Fold state of each card's answer (open/collapsed), keyed by the DIVIDER
 * block's id and kept outside React state so it survives node views being
 * recreated. The answer starts collapsed for every card — fresh or loaded —
 * like a Notion toggle: the divider row toggles it, and it opens by itself
 * when the caret enters one of its lines.
 */
const qaFold = new Map<string, boolean>()
const foldListeners = new Set<() => void>()

function setQaFold(dividerId: string, open: boolean): void {
  qaFold.set(dividerId, open)
  for (const listener of foldListeners) listener()
}

function useQaFold(dividerId: string): [boolean, (open: boolean) => void] {
  const subscribe = useCallback((listener: () => void): (() => void) => {
    foldListeners.add(listener)
    return () => {
      foldListeners.delete(listener)
    }
  }, [])
  const getSnapshot = useCallback(() => qaFold.get(dividerId) ?? false, [dividerId])
  const open = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const setOpen = useCallback((value: boolean): void => setQaFold(dividerId, value), [dividerId])
  return [open, setOpen]
}

/** 1-based position of the block among all `qa` blocks in document order
 * (same numbering rule as the reading view). Never stored in the file. */
function qaNumber(editor: QaEditor, blockId: string): number {
  type Node = { id?: string; type?: string; children?: unknown }
  let count = 0
  const walk = (blocks: ReadonlyArray<Node>): boolean => {
    for (const b of blocks) {
      if (b.type === 'qa') count += 1
      if (b.id === blockId) return true
      if (Array.isArray(b.children) && walk(b.children as ReadonlyArray<Node>)) return true
    }
    return false
  }
  walk(editor.document as unknown as ReadonlyArray<Node>)
  return Math.max(count, 1)
}

function dividerOf(parent: QaBlockLike): QaBlockLike | undefined {
  return (parent.children ?? []).find((child) => child.type === 'qaAnswer')
}

function isBlockEmpty(block: QaBlockLike | undefined): boolean {
  const items = block?.content ?? []
  return (
    items.length === 0 || items.every((item) => item.type === 'text' && (item.text ?? '') === '')
  )
}

/** Locate a block nested (at any depth) inside a `qa` card: returns that card
 * and the block's index among its direct children, or null. */
export function qaChildContext(
  editor: QaEditorLike,
  blockId: string
): { parent: QaBlockLike; index: number } | null {
  const walk = (blocks: unknown): { parent: QaBlockLike; index: number } | null => {
    if (!Array.isArray(blocks)) return null
    for (const block of blocks as QaBlockLike[]) {
      if (block.type === 'qa') {
        const index = (block.children ?? []).findIndex((child) => child.id === blockId)
        if (index !== -1) return { parent: block, index }
      }
      const nested = walk(block.children)
      if (nested !== null) return nested
    }
    return null
  }
  return walk(editor.document)
}

/** Move the caret into the first answer line after the divider at
 * `dividerIndex` (creating it when the divider is the last child) and reveal
 * the answer. */
function enterAnswer(editor: QaEditorLike, parent: QaBlockLike, dividerIndex: number): void {
  const divider = parent.children?.[dividerIndex]
  if (divider === undefined) return
  const first = parent.children?.[dividerIndex + 1]
  if (first === undefined) {
    const inserted = editor.insertBlocks([{ type: 'paragraph' }], divider, 'after')
    if (inserted.length > 0) editor.setTextCursorPosition(inserted[0].id, 'end')
  } else {
    editor.setTextCursorPosition(first.id, 'start')
  }
  setQaFold(divider.id, true)
}

/** Park the caret at the end of the last question line — the block before the
 * divider, or the card's own question when the divider is its first child. */
function parkCaretInQuestion(
  editor: QaEditorLike,
  parent: QaBlockLike,
  dividerIndex: number
): void {
  const target = dividerIndex > 0 ? parent.children?.[dividerIndex - 1] : parent
  if (target !== undefined) editor.setTextCursorPosition(target.id, 'end')
}

/**
 * Backspace at the start of an empty question. BlockNote's default would turn
 * the card into a plain paragraph while keeping its children — leaving the
 * structural "Show answer" divider (and its lines) nested under it. Instead
 * the card is removed and its lines (minus the divider) stay as ordinary
 * blocks after it; a fresh card with nothing written simply goes away.
 * Returns true when handled — the caller must then cancel the default.
 */
export function handleQaEmptyQuestionBackspace(editor: QaEditorLike): boolean {
  const current = editor.getTextCursorPosition().block as unknown as QaBlockLike
  if (current.type !== 'qa' || !isBlockEmpty(current)) return false
  // Only lines with content are worth keeping (empty ones carry nothing).
  const keep = (current.children ?? []).filter(
    (child) => child.type !== 'qaAnswer' && !(child.type === 'paragraph' && isBlockEmpty(child))
  )
  let caretId: string | undefined
  if (keep.length > 0) {
    const inserted = editor.insertBlocks(keep, current, 'after')
    if (inserted.length > 0) caretId = inserted[0].id
  }
  editor.removeBlocks([current.id])
  if (caretId !== undefined) editor.setTextCursorPosition(caretId, 'start')
  return true
}

/**
 * Whether the caret sits on the first (`'start'`) or last (`'end'`) VISUAL
 * line of its block: a wrapped line ends before its text does, so the caret's
 * edge is compared with the block content's edge. Returns false without
 * layout information (e.g. no selection rects), leaving the exact-position
 * check to decide.
 */
export function onEdgeVisualLine(
  editor: {
    getTextCursorPosition(): { block: { id: string } }
    prosemirrorView: { dom: HTMLElement }
  },
  edge: 'start' | 'end'
): boolean {
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0 || !selection.isCollapsed) return false
  const caret = selection.getRangeAt(0).getBoundingClientRect()
  if (caret.height === 0) return false
  const blockId = editor.getTextCursorPosition().block.id
  const content = editor.prosemirrorView.dom.querySelector(
    `.bn-block-outer[data-id="${blockId}"] > .bn-block > .bn-block-content`
  )
  if (content === null) return false
  const bounds = content.getBoundingClientRect()
  return edge === 'end'
    ? caret.bottom >= bounds.bottom - caret.height * 0.75
    : caret.top <= bounds.top + caret.height * 0.75
}

/**
 * Keyboard flow across the divider, invoked from the editor's capture-phase
 * keydown handler: Enter on an empty last question line and ArrowDown at the
 * end of a last question line move into the first answer line; ArrowUp at the
 * start of the first answer line moves back to the end of the last question
 * line; Backspace at the start of the first answer line steps back into the
 * question (deleting the answer line first when it is empty, unless it is the
 * only one — the section always keeps a line). Returns true when handled —
 * the caller must then cancel the default.
 */
export function handleQaDividerKey(
  editor: QaEditorLike,
  key: string,
  atBlockStart: boolean,
  atBlockEnd: boolean
): boolean {
  const current = editor.getTextCursorPosition().block as unknown as QaBlockLike
  // The card's own question line (its first line): when no further question
  // line follows, ArrowDown at its end moves into the first answer line —
  // the default would instead select the divider block.
  if (current.type === 'qa') {
    if (key !== 'ArrowDown' || !atBlockEnd) return false
    if (current.children?.[0]?.type !== 'qaAnswer') return false
    enterAnswer(editor, current, 0)
    return true
  }
  const context = qaChildContext(editor, current.id)
  if (context === null) return false
  const { parent, index } = context
  const children = parent.children ?? []
  const next = children[index + 1]
  if ((key === 'Enter' || key === 'ArrowDown') && next?.type === 'qaAnswer') {
    if (key === 'Enter' ? isBlockEmpty(children[index]) : atBlockEnd) {
      enterAnswer(editor, parent, index + 1)
      return true
    }
    return false
  }
  if (
    key === 'Backspace' &&
    atBlockStart &&
    index > 0 &&
    children[index - 1]?.type === 'qaAnswer'
  ) {
    // An empty answer line is deleted — unless it is the only one: the
    // section always keeps a line (the caret just steps back into the question).
    if (isBlockEmpty(children[index]) && index < children.length - 1) {
      editor.removeBlocks([current.id])
    }
    parkCaretInQuestion(editor, parent, index - 1)
    return true
  }
  // ArrowUp at the start of the first answer line: to the end of the last
  // question line — the default would instead select the divider block.
  if (key === 'ArrowUp' && atBlockStart && index > 0 && children[index - 1]?.type === 'qaAnswer') {
    parkCaretInQuestion(editor, parent, index - 1)
    return true
  }
  return false
}

/**
 * The frame: the card itself — legend chip (status circle + number), the
 * delete chip, and the slot where BlockNote renders the question (the block's
 * own view) followed by the nested blocks: question lines, the divider, and
 * the answer lines.
 */
function QaBlockFrame(props: ReactCustomBlockFrameProps<typeof qaConfig>): React.JSX.Element {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const block = props.block
  const editor = props.editor
  const answered = block.props.answered
  const divider = dividerOf(block as unknown as QaBlockLike)

  // The number depends on the whole document (blocks inserted/removed above
  // this one), not just on this block — re-render on any content change.
  const [, setTick] = useState(0)
  useEditorChange(() => setTick((t) => t + 1), editor)
  const number = qaNumber(editor, block.id)

  // The answer lines are hidden with CSS while collapsed, so the caret could
  // travel into invisible content. Whenever the selection lands on a line
  // after the divider (Enter/ArrowDown across it, "Show answer", the
  // slash-menu routing, ...), reveal the answer.
  useEditorSelectionChange(() => {
    if (divider === undefined || qaFold.get(divider.id) === true) return
    const children = (block.children ?? []) as unknown as QaBlockLike[]
    const dividerAt = children.findIndex((child) => child.id === divider.id)
    const selectedId = editor.getTextCursorPosition().block.id
    if (children.findIndex((child) => child.id === selectedId) > dividerAt) {
      setQaFold(divider.id, true)
    }
  }, editor)

  // BlockNote/ProseMirror handle pointer events high up in the DOM and map
  // a click on anything inside a block to the nearest text position, so a
  // plain button never receives its click. Stop the events at the earliest
  // point (capture phase on `window`) for the card's own controls and invoke
  // the action from here via refs (stopped events never reach React).
  const actionsRef = useRef<Record<string, () => void>>({})
  useEffect(() => {
    actionsRef.current = {
      status: () => editor.updateBlock({ id: block.id }, { props: { answered: !answered } }),
      delete: () => {
        editor.removeBlocks([block.id])
      },
      // "Add answer" (shown while the card has no divider): append the
      // divider and a first answer line after the question lines. The section
      // starts collapsed; the caret stays where it is. (The frame's editor
      // type only knows this block's own config, hence the widened view.)
      'add-answer': () => {
        const inserted = (editor as unknown as QaEditorLike).insertBlocks(
          [{ type: 'qaAnswer' }, { type: 'paragraph' }],
          block as unknown as QaBlockLike,
          'last-child'
        )
        if (inserted.length > 0) setQaFold(inserted[0].id, false)
      }
    }
  })
  useEffect(() => {
    const stop = (e: Event): void => {
      const frame = frameRef.current
      if (frame === null) return
      const target = e.target
      if (!(target instanceof Element)) return
      const control = target.closest('button[data-qa-action]')
      if (control === null || !frame.contains(control)) return
      e.stopPropagation()
      // Also cancel the browser's default on mousedown: a button inside the
      // contenteditable root would otherwise let the browser move the DOM
      // selection next to it, which ProseMirror resolves to a gap cursor.
      if (e.type === 'mousedown') e.preventDefault()
      if (e.type === 'click') actionsRef.current[control.getAttribute('data-qa-action') ?? '']?.()
    }
    const types = ['mousedown', 'pointerdown', 'click', 'dblclick'] as const
    for (const evtType of types) window.addEventListener(evtType, stop, true)
    return () => {
      for (const evtType of types) window.removeEventListener(evtType, stop, true)
    }
  }, [])

  // Clicking the card outside its controls places the caret into the
  // question — an empty question has no caret-mappable position, so clicks
  // would otherwise appear to do nothing. Clicks inside a nested block
  // (question lines, the divider, answer lines) are left to ProseMirror, as
  // are clicks on existing question text.
  useEffect(() => {
    const el = frameRef.current
    if (el === null) return
    const handler = (e: MouseEvent): void => {
      const target = e.target
      if (!(target instanceof Element)) return
      if (target.closest('button') !== null) return
      const inOwnContent = target.closest('.qa-inner') !== null
      const inChildBlock = target.closest('.bn-block-content') !== null
      if (!inOwnContent && inChildBlock) return
      const items = Array.isArray(block.content) ? block.content : []
      const questionEmpty =
        items.length === 0 ||
        items.every(
          (item) =>
            item.type === 'text' &&
            typeof (item as { text?: string }).text === 'string' &&
            (item as { text?: string }).text === ''
        )
      if (!questionEmpty && inOwnContent && target.closest('.bn-inline-content') !== null) {
        return
      }
      editor.setTextCursorPosition(block, 'end')
      editor.focus()
    }
    el.addEventListener('click', handler)
    return () => el.removeEventListener('click', handler)
  }, [editor, block])

  return (
    <div ref={frameRef} className={answered ? 'qa qa-answered' : 'qa qa-open'}>
      <div className="qa-title">
        <button
          type="button"
          className="qa-status"
          data-qa-action="status"
          title={answered ? 'Mark as open' : 'Mark as answered'}
          aria-label={answered ? 'Mark as open' : 'Mark as answered'}
        >
          {answered ? (
            <CircleCheck className="qa-status-icon" />
          ) : (
            <Circle className="qa-status-icon" />
          )}
        </button>
        <span className="qa-number">Q{number}</span>
      </div>
      <button
        type="button"
        className="qa-delete"
        data-qa-action="delete"
        title="Delete question"
        aria-label="Delete question"
      >
        <Trash2 className="qa-delete-icon" />
      </button>
      <div className="qa-body" ref={props.slotRef} />
    </div>
  )
}

/** The block's own content: the "Que" header and the first question line.
 * (Every card has an answer section — the divider block renders its row — so
 * the "Add answer" row below only appears if that divider was deleted.) */
function QaBlockView({
  block,
  contentRef
}: ReactCustomBlockRenderProps<typeof qaConfig>): React.JSX.Element {
  const hasDivider = dividerOf(block as unknown as QaBlockLike) !== undefined
  const items = Array.isArray(block.content) ? block.content : []
  const questionEmpty =
    items.length === 0 ||
    items.every(
      (item) =>
        item.type === 'text' &&
        typeof (item as { text?: string }).text === 'string' &&
        (item as { text?: string }).text === ''
    )

  return (
    <div className="qa-inner">
      {/* Section header: a row of its own above the question lines. */}
      <div className="qa-label qa-section">Que</div>
      <div className="qa-head">
        <div className="qa-question-wrap">
          <div className="qa-question" ref={contentRef} />
          {questionEmpty && <div className="qa-placeholder">Type your question...</div>}
        </div>
      </div>
      {!hasDivider && (
        <button
          type="button"
          className="qa-expand"
          data-qa-action="add-answer"
          aria-expanded={false}
          aria-label="Add answer"
        >
          <ChevronDown className="qa-expand-icon" />
          <span>Add answer</span>
        </button>
      )}
    </div>
  )
}

/**
 * The divider block: the "Show / Hide answer" row between the question lines
 * and the answer lines. While collapsed, CSS hides every block after it; the
 * card's frame reveals the answer when the caret enters one of its lines.
 */
function QaAnswerView({
  block,
  editor
}: ReactCustomBlockRenderProps<typeof qaAnswerConfig>): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useQaFold(block.id)

  // Whether answer lines follow the divider. They are siblings, so this block
  // itself does not change when they do — recompute on any content change.
  const [, setTick] = useState(0)
  useEditorChange(() => setTick((t) => t + 1), editor)
  const context = qaChildContext(editor as unknown as QaEditorLike, block.id)
  // The answer lines: the blocks after the divider.
  const following = context === null ? [] : (context.parent.children ?? []).slice(context.index + 1)
  const hasLines = following.length > 0
  const label = open ? 'Hide answer' : 'Show answer'
  // The answer counts as empty while every line is an empty paragraph — those
  // lines then show the "Type your answer..." hint (CSS, keyed on the
  // `qa-ans-empty` class below).
  const answerEmpty = following.every((child) => child.type === 'paragraph' && isBlockEmpty(child))

  const actionsRef = useRef<Record<string, () => void>>({})
  useEffect(() => {
    actionsRef.current = {
      toggle: () => {
        const wide = editor as unknown as QaEditorLike
        const ctx = qaChildContext(wide, block.id)
        if (ctx === null) return
        if (open && hasLines) {
          // Hiding: if the caret sits in an answer line, park it at the end
          // of the question so it is not hidden with them.
          const selectedId = wide.getTextCursorPosition().block.id
          const selectedAt = (ctx.parent.children ?? []).findIndex(
            (child) => child.id === selectedId
          )
          if (selectedAt > ctx.index) parkCaretInQuestion(wide, ctx.parent, ctx.index)
          setOpen(false)
          return
        }
        // Showing: the caret moves into the first answer line (created on the
        // fly in the unlikely case the divider has none).
        enterAnswer(wide, ctx.parent, ctx.index)
      }
    }
  })
  useEffect(() => {
    const stop = (e: Event): void => {
      const root = rootRef.current
      if (root === null) return
      const target = e.target
      if (!(target instanceof Element)) return
      const control = target.closest('button[data-qaa-action]')
      if (control === null || !root.contains(control)) return
      e.stopPropagation()
      if (e.type === 'mousedown') e.preventDefault()
      if (e.type === 'click') actionsRef.current[control.getAttribute('data-qaa-action') ?? '']?.()
    }
    const types = ['mousedown', 'pointerdown', 'click', 'dblclick'] as const
    for (const evtType of types) window.addEventListener(evtType, stop, true)
    return () => {
      for (const evtType of types) window.removeEventListener(evtType, stop, true)
    }
  }, [])

  return (
    <div
      ref={rootRef}
      className={
        open
          ? answerEmpty
            ? 'qa-ans qa-ans-empty'
            : 'qa-ans'
          : answerEmpty
            ? 'qa-ans qa-ans-folded qa-ans-empty'
            : 'qa-ans qa-ans-folded'
      }
    >
      <button
        type="button"
        className="qa-expand"
        data-qaa-action="toggle"
        aria-expanded={open && hasLines}
        aria-label={label}
      >
        <ChevronDown className={open && hasLines ? 'qa-expand-icon open' : 'qa-expand-icon'} />
        <span>{label}</span>
      </button>
      {/* The answer section's header row, under the toggle — only while the
          answer lines below it are visible. */}
      {open && hasLines && <div className="qa-label qa-section qa-ans-header">Ans</div>}
    </div>
  )
}

const QaBlockSpec = createReactBlockSpec(qaConfig, {
  // Same nesting as the callout: Enter in the question starts a new question
  // line (the first nested block, before the divider); Enter on the last
  // empty answer line exits below the card. Crossing the divider between the
  // sections is handled by `handleQaDividerKey`.
  experimental_keyboard: { enter: 'into-children', emptyChildEnter: 'exit-at-end' },
  render: (props) => <QaBlockView {...props} />,
  renderFrame: (props) => <QaBlockFrame {...props} />
})

const QaAnswerBlockSpec = createReactBlockSpec(qaAnswerConfig, {
  render: (props) => <QaAnswerView {...props} />
})

export { QaBlockSpec, QaAnswerBlockSpec }
