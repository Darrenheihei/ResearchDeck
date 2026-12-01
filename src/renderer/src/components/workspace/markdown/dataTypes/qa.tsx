import { useState } from 'react'
import { ChevronDown, Circle, CircleCheck, Trash2 } from 'lucide-react'
import { hardenBreaks } from '../ast'
import { getMarkdownHost } from '../host'
import { defineDataType } from '../types'
import type { MdastNode } from '../types'
import './qa.css'

/**
 * Q&A cards — `[!que]` / `[!ans]` blockquotes.
 *
 * Syntax (the `[ ]` checkbox records the answered state; `[x]` = answered):
 *   > [!que] [ ]
 *   > Question line 1
 *   > Question line 2
 *   > [!ans]
 *   > Answer (optional, rich markdown, multi-line)
 *
 * The question section runs until the `[!ans]` marker; the answer until the
 * end of the blockquote. The two sections may also be separated by a blank
 * line into two adjacent blockquotes — the question consumes its `[!ans]`
 * sibling. Separate multiple Q&As with blank lines.
 *
 * The question number is NOT stored — it is the question's position in the
 * file, computed at render time. A future "menu page" can parse each file
 * with the same `remarkDataTypes` pipeline and collect the
 * `data-md-dt="qa"` payloads: `{ number, answered, question, answer }`
 * (plain-text Q/A included for listing).
 */

/** Payload produced by `claimQa` (JSON-serialized into the hast node). */
export interface QaPayload {
  /** 1-based position among the file's questions (computed, never stored). */
  number: number
  answered: boolean
  /** Plain-text question, lines preserved as `\n`. */
  question: string
  /** Plain-text answer (`undefined` when the question has none yet). */
  answer?: string
}

interface QaState {
  count: number
}

const QA_MARKER_RE = /^\[!que\][ \t]*(\[[xX ]\])?/
const ANS_MARKER = '[!ans]'

/** Collect the plain text of a node; block boundaries become `\n`. */
function textOf(node: MdastNode): string {
  let out = ''
  const walk = (n: MdastNode): void => {
    if (n.type === 'text' && typeof n.value === 'string') {
      out += n.value
      return
    }
    if (n.type === 'paragraph' && out.length > 0 && !out.endsWith('\n')) out += '\n'
    for (const child of n.children ?? []) walk(child)
  }
  walk(node)
  return out.trim()
}

/** Normalize the text right after a marker: strip spaces and a bare EOL. */
function afterMarker(value: string): string {
  return value.replace(/^[^\S\n]*\n?/, '')
}

/**
 * Flip the `[!que]` checkbox of the Nth question (document order) directly in
 * the file on disk; `answered` is the CURRENT state, so it is inverted.
 */
async function toggleAnswered(
  vaultId: string,
  relPath: string,
  questionNumber: number,
  answered: boolean
): Promise<boolean> {
  const res = await window.api.vault.readFile({ id: vaultId, relPath })
  if (!res.ok) return false
  const text = new TextDecoder('utf-8').decode(res.data)
  let seen = 0
  let changed = false
  const next = text.replace(/\[!que\]([ \t]*)(\[[xX ]\])?/g, (marker: string, gap: string) => {
    seen += 1
    if (seen !== questionNumber) return marker
    changed = true
    const checkbox = answered ? '[ ]' : '[x]'
    return `[!que]${gap.length > 0 ? gap : ' '}${checkbox}`
  })
  if (!changed) return false
  const write = await window.api.vault.writeFile({
    id: vaultId,
    relPath,
    data: new TextEncoder().encode(next)
  })
  return write.ok
}

/**
 * Remove the Nth Q&A — its `[!que]` block through the next one (or EOF) —
 * directly from the file on disk.
 */
async function deleteQaInFile(
  vaultId: string,
  relPath: string,
  questionNumber: number
): Promise<boolean> {
  const res = await window.api.vault.readFile({ id: vaultId, relPath })
  if (!res.ok) return false
  const lines = new TextDecoder('utf-8').decode(res.data).split('\n')

  const stripQuote = (line: string): string => line.replace(/^[ \t]*(>[ \t]?)+/, '')
  const isQueLine = (line: string): boolean => stripQuote(line).startsWith('[!que]')

  let seen = 0
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (!isQueLine(lines[i])) continue
    seen += 1
    if (seen === questionNumber) {
      start = i
      break
    }
  }
  if (start === -1) return false

  // The block ends at the next question (or EOF); the `[!ans]` section inside
  // it goes away with it.
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (isQueLine(lines[i])) {
      end = i
      break
    }
  }

  lines.splice(start, end - start)
  // Also drop one blank separator line left behind at the deletion point.
  if (start < lines.length && lines[start].trim() === '') lines.splice(start, 1)

  const write = await window.api.vault.writeFile({
    id: vaultId,
    relPath,
    data: new TextEncoder().encode(lines.join('\n'))
  })
  return write.ok
}

/** Locate a line-start `[!ans]` inside a paragraph; returns the split point. */
function findAnsBoundary(para: MdastNode): { nodeIndex: number; valueCut: number } | null {
  const children = para.children ?? []
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child.type !== 'text' || typeof child.value !== 'string') continue
    if (i === 0 && child.value.startsWith(ANS_MARKER)) return { nodeIndex: i, valueCut: 0 }
    const at = child.value.indexOf(`\n${ANS_MARKER}`)
    if (at !== -1) return { nodeIndex: i, valueCut: at + 1 }
  }
  return null
}

/** Detect `> [!que] [ ]` blockquotes; split question and answer sections. */
function claimQa(
  node: MdastNode,
  parent: MdastNode | null | undefined,
  state: QaState
): QaPayload | null {
  const blocks = node.children
  if (!Array.isArray(blocks) || blocks.length === 0) return null
  const first = blocks[0]
  if (!first || first.type !== 'paragraph' || !Array.isArray(first.children)) return null
  const firstText = first.children.find((c) => c.type === 'text' && typeof c.value === 'string')
  if (!firstText || typeof firstText.value !== 'string') return null

  const match = QA_MARKER_RE.exec(firstText.value)
  if (!match) return null
  const answered = match[1] !== undefined && match[1].toLowerCase() === '[x]'

  // Strip the `[!que] [ ]` marker line from the first block.
  const newlineAt = firstText.value.indexOf('\n')
  firstText.value = newlineAt === -1 ? '' : firstText.value.slice(newlineAt + 1)

  // Find where the answer starts: an `[!ans]` marker at a line start inside
  // any of this blockquote's paragraphs (contiguous layout — note a bare `>`
  // line splits the section into multiple paragraphs), else — after all
  // question blocks — in a following `[!ans]` sibling blockquote.
  let qBlocks: MdastNode[] = blocks
  let aBlocks: MdastNode[] = []
  for (let j = 0; j < blocks.length; j++) {
    const block = blocks[j]
    if (block.type !== 'paragraph' || !Array.isArray(block.children)) continue
    const boundary = findAnsBoundary(block)
    if (boundary === null) continue
    const boundaryNode = block.children[boundary.nodeIndex]
    const value = boundaryNode.value ?? ''
    const left = boundary.valueCut === 0 ? '' : value.slice(0, boundary.valueCut - 1)
    const right = afterMarker(value.slice(boundary.valueCut + ANS_MARKER.length))
    const questionPara: MdastNode = {
      type: 'paragraph',
      children: [
        ...block.children.slice(0, boundary.nodeIndex),
        ...(left === '' ? [] : [{ type: 'text', value: left } as MdastNode])
      ]
    }
    boundaryNode.value = right
    const answerPara: MdastNode = {
      type: 'paragraph',
      children: [boundaryNode, ...block.children.slice(boundary.nodeIndex + 1)]
    }
    qBlocks = [...blocks.slice(0, j), questionPara]
    aBlocks = [answerPara, ...blocks.slice(j + 1)]
    break
  }

  const question = qBlocks.map(textOf).filter(Boolean).join('\n')

  // Blank-line layout: the answer lives in the following `[!ans]` blockquote
  // sibling — consume it.
  if (aBlocks.length === 0 && parent && Array.isArray(parent.children)) {
    const idx = parent.children.indexOf(node)
    const sibling = idx !== -1 ? parent.children[idx + 1] : undefined
    const sFirst = sibling?.children?.[0]
    const sText =
      sFirst && sFirst.type === 'paragraph'
        ? (sFirst.children ?? []).find(
            (c) =>
              c.type === 'text' && typeof c.value === 'string' && c.value.startsWith(ANS_MARKER)
          )
        : undefined
    if (sibling && sText && typeof sText.value === 'string') {
      sText.value = afterMarker(sText.value.slice(ANS_MARKER.length))
      const sEmpty = !(sFirst?.children ?? []).some(
        (c) => c.type !== 'text' || (typeof c.value === 'string' && c.value.trim() !== '')
      )
      if (sEmpty) sibling.children?.shift()
      aBlocks = sibling.children ?? []
      parent.children.splice(idx + 1, 1)
    }
  }

  // The card renders the question from the payload; children carry the
  // (rich-markdown) answer only.
  node.children = aBlocks
  const answer = aBlocks.map(textOf).filter(Boolean).join('\n\n') || undefined
  hardenBreaks(node)

  const payload: QaPayload = { number: ++state.count, answered, question }
  if (answer !== undefined) payload.answer = answer
  return payload
}

function QaView({
  payload,
  children
}: {
  payload: QaPayload
  children?: React.ReactNode
}): React.JSX.Element {
  // react-markdown hands us an array (possibly holding only whitespace) —
  // treat a whitespace-only set as "no answer".
  const childList = Array.isArray(children) ? children : children != null ? [children] : []
  const hasAnswer = childList.some((child) => {
    if (child === null || child === undefined || child === false) return false
    if (typeof child === 'string') return child.trim() !== ''
    return true
  })

  // Answers start collapsed; the chevron button reveals them.
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)

  // Clicking the status circle flips the `[!que]` checkbox in the file and
  // refreshes the view.
  const toggleStatus = (): void => {
    const host = getMarkdownHost()
    if (saving || host === null) return
    setSaving(true)
    toggleAnswered(host.vaultId, host.relPath, payload.number, payload.answered)
      .then((done) => {
        if (!done) {
          console.error('[qa] Failed to toggle the answered checkbox in the file.')
          return
        }
        host.reload()
      })
      .catch((err) => {
        console.error('[qa] Failed to toggle the answered state:', err)
      })
      .finally(() => setSaving(false))
  }

  // Removes the whole `[!que]`/`[!ans]` block from the file and refreshes.
  const deleteThis = (): void => {
    const host = getMarkdownHost()
    if (deleting || host === null) return
    setDeleting(true)
    deleteQaInFile(host.vaultId, host.relPath, payload.number)
      .then((done) => {
        if (!done) {
          console.error('[qa] Failed to delete the question from the file.')
          return
        }
        host.reload()
      })
      .catch((err) => {
        console.error('[qa] Failed to delete the question:', err)
      })
      .finally(() => setDeleting(false))
  }

  return (
    <div className={`qa ${payload.answered ? 'qa-answered' : 'qa-open'}`}>
      <div className="qa-title">
        <button
          type="button"
          className={saving ? 'qa-status pending' : 'qa-status'}
          title={payload.answered ? 'Mark as open' : 'Mark as answered'}
          aria-label={payload.answered ? 'Mark as open' : 'Mark as answered'}
          disabled={saving}
          onClick={toggleStatus}
        >
          {payload.answered ? (
            <CircleCheck className="qa-status-icon" />
          ) : (
            <Circle className="qa-status-icon" />
          )}
        </button>
        <span className="qa-number">Q{payload.number}</span>
      </div>
      {/* Delete control mirrors the legend chip on the right border; it is
          revealed on hover (opacity, so the layout never shifts). */}
      <button
        type="button"
        className={deleting ? 'qa-delete pending' : 'qa-delete'}
        title="Delete question"
        aria-label="Delete question"
        disabled={deleting}
        onClick={deleteThis}
      >
        <Trash2 className="qa-delete-icon" />
      </button>
      <div className="qa-head">
        <div className="qa-question">{payload.question}</div>
        {hasAnswer && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? 'Hide answer' : 'Show answer'}
            className="qa-toggle"
            onClick={(): void => setOpen(!open)}
          >
            <ChevronDown className={`qa-toggle-icon${open ? ' open' : ''}`} />
          </button>
        )}
      </div>
      {!hasAnswer ? (
        <div className="qa-answer qa-answer-none">No answer yet.</div>
      ) : (
        <div className={open ? 'qa-answer open' : 'qa-answer'} aria-hidden={!open}>
          <div className="qa-answer-inner">{childList}</div>
        </div>
      )}
    </div>
  )
}

/** Q&A cards: auto-numbered question with an optional, markable answer. */
export const qaDataType = defineDataType<QaPayload, QaState>({
  id: 'qa',
  nodeType: 'blockquote',
  createState: () => ({ count: 0 }),
  claim: claimQa,
  render: (payload, children) => <QaView payload={payload}>{children}</QaView>
})
