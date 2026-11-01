/**
 * Per-viewer host context for data-type renderers. `MarkdownViewer` registers
 * itself while mounted so modules can interact with the file being rendered
 * (e.g. rewrite it) and refresh the view afterwards.
 */
export interface MarkdownHost {
  vaultId: string
  relPath: string
  /** Re-read and re-render the current file. */
  reload: () => void
}

let host: MarkdownHost | null = null

export function setMarkdownHost(next: MarkdownHost | null): void {
  host = next
}

export function getMarkdownHost(): MarkdownHost | null {
  return host
}
