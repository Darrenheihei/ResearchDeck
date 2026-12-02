import type { BodyEditor } from './CalloutBlock'

/** The note-body editors currently mounted, by vault-relative path. Only the
 * active tab's editor is mounted, so this holds at most one entry; actions
 * outside the editor ("Paste as citation" in the file tree) find the live
 * editor here to append through it rather than writing the file underneath
 * unsaved edits. */
const editors = new Map<string, BodyEditor>()

export function registerBodyEditor(relPath: string, editor: BodyEditor | null): void {
  if (editor === null) editors.delete(relPath)
  else editors.set(relPath, editor)
}

export function bodyEditorFor(relPath: string): BodyEditor | null {
  return editors.get(relPath) ?? null
}
