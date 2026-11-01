import { useState } from 'react'
import {
  Bug,
  Check,
  CircleCheck,
  CircleHelp,
  ClipboardList,
  Flame,
  Info,
  List,
  Pencil,
  Quote,
  TriangleAlert,
  X,
  Zap
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { defineDataType } from '../types'
import type { MdastNode } from '../types'
import './callout.css'

/** Payload produced by `claimCallout`, JSON-serialized into the hast node. */
interface CalloutPayload {
  type: string
  title: string
  /** `undefined` = not foldable; otherwise foldable with this initial state. */
  fold?: 'open' | 'closed'
}

const CALLOUT_MARKER_RE = /^\[!([A-Za-z-]+)\]([+-]?)\s*/

/** Obsidian's default palette, keyed by callout type (incl. aliases). */
const CALLOUT_COLORS: Record<string, string> = {
  note: '#448aff',
  abstract: '#00b8d4',
  summary: '#00b8d4',
  tldr: '#00b8d4',
  info: '#086ddd',
  todo: '#008de4',
  tip: '#00bfa5',
  hint: '#00bfa5',
  important: '#00bfa5',
  success: '#08b94e',
  check: '#08b94e',
  done: '#08b94e',
  question: '#e0ac00',
  help: '#e0ac00',
  faq: '#e0ac00',
  warning: '#e0ac00',
  caution: '#e0ac00',
  attention: '#e0ac00',
  failure: '#ff5566',
  fail: '#ff5566',
  missing: '#ff5566',
  danger: '#e05252',
  error: '#e05252',
  bug: '#f14c14',
  example: '#7852ee',
  quote: '#9e9e9e',
  cite: '#9e9e9e'
}

/** Obsidian's default icons, keyed by callout type (incl. aliases). */
const CALLOUT_ICONS: Record<string, LucideIcon> = {
  note: Pencil,
  abstract: ClipboardList,
  summary: ClipboardList,
  tldr: ClipboardList,
  info: Info,
  todo: CircleCheck,
  tip: Flame,
  hint: Flame,
  important: Flame,
  success: Check,
  check: Check,
  done: Check,
  question: CircleHelp,
  help: CircleHelp,
  faq: CircleHelp,
  warning: TriangleAlert,
  caution: TriangleAlert,
  attention: TriangleAlert,
  failure: X,
  fail: X,
  missing: X,
  danger: Zap,
  error: Zap,
  bug: Bug,
  example: List,
  quote: Quote,
  cite: Quote
}

/** Obsidian's default titles, keyed by callout type (incl. aliases). */
const CALLOUT_TITLES: Record<string, string> = {
  note: 'Note',
  abstract: 'Abstract',
  summary: 'Summary',
  tldr: 'TL;DR',
  info: 'Info',
  todo: 'Todo',
  tip: 'Tip',
  hint: 'Hint',
  important: 'Important',
  success: 'Success',
  check: 'Check',
  done: 'Done',
  question: 'Question',
  help: 'Help',
  faq: 'FAQ',
  warning: 'Warning',
  caution: 'Caution',
  attention: 'Attention',
  failure: 'Failure',
  fail: 'Fail',
  missing: 'Missing',
  danger: 'Danger',
  error: 'Error',
  bug: 'Bug',
  example: 'Example',
  quote: 'Quote',
  cite: 'Cite'
}

/** Recursively turn single newlines in text nodes into hard breaks. */
function hardenBreaks(node: MdastNode): void {
  const children = node.children
  if (!Array.isArray(children)) return
  const next: MdastNode[] = []
  for (const child of children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
      const parts = child.value.split('\n')
      parts.forEach((part, i) => {
        if (i > 0) next.push({ type: 'break' })
        const clean = part.endsWith('\r') ? part.slice(0, -1) : part
        if (clean !== '') next.push({ type: 'text', value: clean })
      })
    } else {
      hardenBreaks(child)
      next.push(child)
    }
  }
  node.children = next
}

/** Detect `> [!type] Title` blockquotes; strip the marker line from the AST. */
function claimCallout(node: MdastNode): CalloutPayload | null {
  const first = node.children?.[0]
  if (!first || first.type !== 'paragraph' || !Array.isArray(first.children)) return null
  const firstText = first.children.find((c) => c.type === 'text' && typeof c.value === 'string')
  if (!firstText || typeof firstText.value !== 'string') return null

  // The marker is on the first line of the first paragraph; the remainder of
  // that text node (after the newline) belongs to the callout body.
  const newlineAt = firstText.value.indexOf('\n')
  const markerLine = newlineAt === -1 ? firstText.value : firstText.value.slice(0, newlineAt)
  const match = CALLOUT_MARKER_RE.exec(markerLine)
  if (!match) return null

  const type = match[1].toLowerCase()
  const foldMarker = match[2]
  const customTitle = markerLine.slice(match[0].length).trim()
  const title = customTitle || CALLOUT_TITLES[type] || type.charAt(0).toUpperCase() + type.slice(1)

  // Strip the marker line from the paragraph, dropping the paragraph entirely
  // when nothing (but whitespace) remains of it.
  const rest = newlineAt === -1 ? '' : firstText.value.slice(newlineAt)
  firstText.value = rest.startsWith('\n') ? rest.slice(1) : rest
  const hasContent = first.children.some(
    (c) => c.type !== 'text' || (typeof c.value === 'string' && c.value.trim() !== '')
  )
  if (!hasContent && Array.isArray(node.children) && node.children.length > 0) {
    node.children.shift()
  }

  const payload: CalloutPayload = { type, title }
  if (foldMarker === '-') payload.fold = 'closed'
  else if (foldMarker === '+') payload.fold = 'open'

  // Obsidian-style rendering: every `> ` line displays on its own line, so
  // the soft newlines left in the body become hard breaks.
  hardenBreaks(node)

  return payload
}

function CalloutView({
  payload,
  children
}: {
  payload: CalloutPayload
  children?: React.ReactNode
}): React.JSX.Element {
  const type = payload.type.toLowerCase()
  const foldable = payload.fold !== undefined
  const [folded, setFolded] = useState(payload.fold === 'closed')
  const Icon = CALLOUT_ICONS[type] ?? Info
  const color = CALLOUT_COLORS[type] ?? CALLOUT_COLORS.info

  return (
    <div
      className="callout"
      data-callout={type}
      style={{ '--callout-color': color } as React.CSSProperties}
    >
      <div
        className={foldable ? 'callout-title foldable' : 'callout-title'}
        onClick={foldable ? () => setFolded(!folded) : undefined}
      >
        <Icon className="callout-icon shrink-0" />
        <div className="callout-title-inner">{payload.title}</div>
      </div>
      {!folded && <div className="callout-content">{children}</div>}
    </div>
  )
}

/** Obsidian-style callouts: `> [!type] Title` / `> [!type]-` / `> [!type]+`. */
export const calloutDataType = defineDataType<CalloutPayload>({
  id: 'callout',
  nodeType: 'blockquote',
  claim: claimCallout,
  render: (payload, children) => <CalloutView payload={payload}>{children}</CalloutView>
})
