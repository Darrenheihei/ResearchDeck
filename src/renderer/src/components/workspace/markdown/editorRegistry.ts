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

/** What was last loaded or saved of each open note's body, and whether it has
 * unsaved edits — for the tree sync (VaultContext): a change event for the
 * open note's file is an outside change when the body on disk differs from
 * that, and the note reloads then, unless edits are pending (they win). Our
 * own writes read back identical and are skipped. */
const dirty = new Set<string>()
const savedBody = new Map<string, string>()

export function setNoteDirty(relPath: string, isDirty: boolean): void {
  if (isDirty) dirty.add(relPath)
  else dirty.delete(relPath)
}

export function isNoteDirty(relPath: string): boolean {
  return dirty.has(relPath)
}

/** Records the body just written for the note (what `updateBody` was given). */
export function markNoteSaved(relPath: string, body: string): void {
  savedBody.set(relPath, body)
}

export function lastSavedBody(relPath: string): string | undefined {
  return savedBody.get(relPath)
}

/** The note's editor is gone: nothing of it is pending any more. */
export function forgetNote(relPath: string): void {
  dirty.delete(relPath)
  savedBody.delete(relPath)
}
