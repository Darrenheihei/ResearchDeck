/**
 * Per-viewer host context for data-type renderers. `MarkdownViewer` registers
 * itself while mounted so modules can interact with the file being rendered
 * (e.g. rewrite it) and refresh the view afterwards.
 */
export interface MarkdownHost {
  vaultId: string
  relPath: string
  /** Re-read the file and re-render the properties panel. The body editor
   * stays mounted (its caret and scroll with it): data types that changed the
   * file update the editor themselves. */
  reload: () => void
  /** Re-read the file and remount the body editor with what is on disk — for
   * a change made outside the app while the note is open (VaultContext, on a
   * watcher event); only called when the editor has no unsaved edits. */
  reloadBody: () => void
}

let host: MarkdownHost | null = null

export function setMarkdownHost(next: MarkdownHost | null): void {
  host = next
}

export function getMarkdownHost(): MarkdownHost | null {
  return host
}
