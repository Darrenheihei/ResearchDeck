import { createReactInlineContentSpec, InlineContentWrapper } from '@blocknote/react'
import { useVault } from '../../../state/VaultContext'
import { revealablePath } from '../../../lib/ui'
import {
  focusReferenceEntry,
  referenceLineFor,
  type CaretEditor,
  type CitationTarget
} from './citation'

/**
 * The citation inline content: a footnote reference `[^n]` shown as a small
 * superscript. Parsed from the `citationHtml` marker the pre-parser emits in
 * place of `[^n]`; serialized back by `colorMarks` (citation → `[^n]`).
 * Clicking it follows the note's `[^n]:` definition to the PDF page — or,
 * when the entry points at a file that is not a PDF, opens that file; an
 * entry that is plain text has nothing to open, so the caret jumps to it in
 * the reference list instead.
 */
export const citationConfig = {
  type: 'citation',
  propSchema: { id: { default: '' } },
  content: 'none'
} as const

/** Resolve a citation's target (vault file or external path) and open it — at
 * the page, with the passage highlighted when the entry carries a search key
 * (over its full length when it carries `len`). */
export async function openCitation(
  target: CitationTarget,
  vaultId: string,
  openFile: (
    relPath: string,
    preview?: boolean,
    page?: number,
    search?: string,
    len?: number
  ) => void
): Promise<void> {
  const res = await window.api.vault.resolvePdfRef({ id: vaultId, ref: target.ref })
  if (!res.ok) {
    console.error('[citation] Failed to resolve the PDF reference:', res.error.message)
    return
  }
  const data = res.data
  if (data.kind === 'vault') {
    openFile(data.relPath, false, target.page, target.search, target.len)
    return
  }
  if (data.kind === 'not-pdf' && data.relPath !== undefined) {
    // A vault file that is not a PDF (a note, an image) opens as a plain
    // tab — there is no page to scroll to.
    openFile(data.relPath, false)
    return
  }
  if (data.kind === 'url') {
    // A cited web page opens in the system browser, like its entry link.
    void window.api.app.openExternal({ url: data.url }).catch((err) => {
      console.error('[citation] Failed to open the URL:', err)
    })
    return
  }
  const absPath = revealablePath(data)
  if (absPath !== null) {
    const reveal = await window.api.vault.revealPath({ absPath })
    if (!reveal.ok) console.error('[citation] Failed to reveal the file:', reveal.error.message)
    return
  }
  console.warn('[citation] PDF file not found:', target.ref)
}

function CitationInlineView({
  inlineContent,
  editor
}: {
  inlineContent: { props: { id: string } }
  editor: CaretEditor
}): React.JSX.Element {
  const { openFile, active } = useVault()
  const id = inlineContent.props.id
  const reference = referenceLineFor(editor, id)
  const onClick = (e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (reference === null) return
    if (reference.target === null) {
      // Nothing to open (plain text): jump to the entry in the list.
      focusReferenceEntry(editor, id)
      return
    }
    if (active !== null) void openCitation(reference.target, active.vault.id, openFile)
  }
  return (
    // The wrapper carries `data-inline-content-type`/`data-id`, so the node
    // survives copy/paste and HTML serialization inside the editor.
    <InlineContentWrapper
      inlineContentType="citation"
      inlineContentProps={inlineContent.props}
      propSchema={citationConfig.propSchema}
    >
      <sup
        className="rd-cite"
        title={reference === null ? `No reference entry for [^${id}]` : reference.line}
        onClick={onClick}
      >
        [{id}]
      </sup>
    </InlineContentWrapper>
  )
}

export const CitationInlineSpec = createReactInlineContentSpec(citationConfig, {
  render: (props) => (
    <CitationInlineView inlineContent={props.inlineContent} editor={props.editor} />
  ),
  parse: (el) =>
    el.hasAttribute('data-rd-citation')
      ? { id: el.getAttribute('data-rd-citation') ?? '' }
      : undefined
})

/**
 * The label of a reference entry: a definition line's `[^n]:`, shown as `[n]`.
 * The file keeps Obsidian's footnote syntax, so `[^n]` in the body still
 * resolves to the entry there. Parsed from the `referenceLabelHtml` marker the
 * pre-parser emits for a line's leading `[^n]:`; serialized back by
 * `colorMarks` (referenceLabel → `[^n]:`). The entry's link follows it, so
 * the line reads "[1] smith2023, p.4".
 */
export const referenceLabelConfig = {
  type: 'referenceLabel',
  propSchema: { id: { default: '' } },
  content: 'none'
} as const

export const ReferenceLabelSpec = createReactInlineContentSpec(referenceLabelConfig, {
  render: (props) => (
    <InlineContentWrapper
      inlineContentType="referenceLabel"
      inlineContentProps={props.inlineContent.props}
      propSchema={referenceLabelConfig.propSchema}
    >
      <span className="rd-ref-label">[{props.inlineContent.props.id}]</span>
    </InlineContentWrapper>
  ),
  parse: (el) =>
    el.hasAttribute('data-rd-reference')
      ? { id: el.getAttribute('data-rd-reference') ?? '' }
      : undefined
})
