import {
  appendCitation,
  appendCitationMarkdown,
  citationFromClipboard,
  insertCitationContent,
  type ClipboardCitation
} from './citation'
import { bodyEditorFor } from './editorRegistry'
import { readMarkdownBody, updateBody, vaultClient } from '../../../lib/vaultClient'

export type PasteCitationResult = 'pasted' | 'empty' | 'failed'

/**
 * "Paste as citation" onto a note (a native context menu's choice): the
 * clipboard as a new reference entry and its `[^n]` marker — a PDF passage
 * ("Copy as citation"), a link, or plain text (see `citationFromClipboard`).
 * With the note's editor mounted, through it, so the change autosaves and
 * shows at once: at the caret when `atCaret` (the editor's own menu — the
 * right-click set the caret), otherwise appended to the end of the body (the
 * file tree's menu). Without one, written into the file. `empty` when the
 * clipboard holds nothing to cite, `failed` when it could not be read or the
 * note could not be written.
 */
export async function pasteAsCitation(
  vaultId: string,
  relPath: string,
  atCaret: boolean
): Promise<PasteCitationResult> {
  let html: string
  let text: string
  try {
    ;({ html, text } = await vaultClient.readClipboard())
  } catch {
    return 'failed'
  }
  const source: ClipboardCitation | null = citationFromClipboard(html, text)
  if (source === null) return 'empty'
  const editor = bodyEditorFor(relPath)
  if (editor !== null) {
    if (atCaret) insertCitationContent(editor, source)
    else appendCitation(editor, source)
    return 'pasted'
  }
  const body = await readMarkdownBody(vaultId, relPath)
  if (body === null) return 'failed'
  const appended = appendCitationMarkdown(body, source)
  return (await updateBody(vaultId, relPath, appended.markdown)) ? 'pasted' : 'failed'
}
