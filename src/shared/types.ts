export type Theme = 'light' | 'dark'

export interface AppSettings {
  version: 1
  theme: Theme
}

export type VaultStatus = 'ok' | 'missing'

export interface VaultSummary {
  id: string
  name: string
  path: string
  createdAt: string
  lastOpenedAt: string
  status: VaultStatus
}

export interface SessionTab {
  id: string
  /** Path relative to the vault root, POSIX separators. */
  relPath: string
  /** Preview tabs (italic, not pinned) are replaced by the next previewed file. */
  pinned: boolean
  /** PDF tabs: a page to jump to when the viewer mounts or when a citation
   * targets this tab (see `openFile`), the passage to highlight there (its
   * search key) and how long the passage is (`len`), so the highlight covers
   * all of it. */
  page?: number
  search?: string
  len?: number
}

/** What "Copy as citation" carries from the PDF viewer to a note: the PDF
 * (vault-relative), the page the selection starts on, and the passage. */
export interface PdfCitationPayload {
  pdf: string
  page: number
  quote: string
}

export interface VaultSession {
  version: 1
  tabs: SessionTab[]
  activeTabId: string | null
}

export interface VaultNode {
  name: string
  /** Relative to the vault root, POSIX separators; '' is the root itself. */
  path: string
  kind: 'file' | 'directory'
  size?: number
  children?: VaultNode[]
}

export interface VaultTree {
  root: VaultNode
  truncated: boolean
}

/** Dedicated per-vault folder where research paper PDFs live. */
export const RESEARCH_PAPERS_DIR = 'Research Papers'

/** Per-vault folder where images and videos embedded in notes are stored —
 * Obsidian's default attachment folder, so the notes reference them by a
 * relative path that works there too. */
export const ATTACHMENTS_DIR = 'attachments'

/** Result of resolving a `PDF` frontmatter reference. `not-pdf` is an
 * existing file that is not a PDF (a note, an image, …): inside the vault it
 * carries `relPath`, outside it `absPath` — it can be opened or revealed, but
 * not previewed. `url` is a URI rather than a file (a web page a citation
 * cites, `mailto:`, …) — not previewable either; opened in the browser. */
export type PdfRefResolution =
  | { kind: 'vault'; relPath: string }
  | { kind: 'external'; absPath: string }
  | { kind: 'missing' }
  | { kind: 'not-pdf'; relPath?: string; absPath?: string }
  | { kind: 'url'; url: string }

export type VaultErrorCode =
  | 'NOT_FOUND'
  | 'NOT_A_DIRECTORY'
  | 'NOT_READABLE'
  | 'NOT_WRITABLE'
  | 'ALREADY_A_VAULT'
  | 'OVERLAPS_EXISTING_VAULT'
  | 'ALREADY_EXISTS'
  | 'INVALID_NAME'
  | 'NOT_REGISTERED'
  | 'INVALID_INPUT'
  | 'UNKNOWN'

export interface VaultError {
  code: VaultErrorCode
  message: string
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: VaultError }

export interface VaultListResult {
  vaults: VaultSummary[]
  lastVaultId: string | null
}

export interface OpenVaultResult {
  vault: VaultSummary
  session: VaultSession
  tree: VaultTree
}

/** A choice from the file tree's context menu, with the row it was made on. */
export interface FileMenuAction {
  action: 'open' | 'openExternal' | 'reveal' | 'delete'
  relPath: string
  kind: 'file' | 'directory'
}

export interface ResearchDeckApi {
  app: {
    getSettings(): Promise<Result<AppSettings>>
    setTheme(payload: { theme: Theme }): Promise<Result<AppSettings>>
    getDefaultVaultParent(): Promise<Result<string>>
    openExternal(payload: { url: string }): Promise<Result<null>>
    /** The PDF viewer reports its current text selection so the native context
     * menu can offer "Copy as citation"; `null` clears it. */
    setPdfCitation(payload: PdfCitationPayload | null): Promise<Result<null>>
    /** The system clipboard's text flavors. "Paste as citation" needs the HTML
     * flavor, where the citation payload travels (see shared/citation.ts). */
    readClipboard(): Promise<Result<{ html: string; text: string }>>
    /** Pop the native context menu of a file or folder in the file tree at the
     * pointer — Open (in a new tab), Open in default app, Show in Finder,
     * Delete, and for a markdown file "Paste as citation"; the choices come
     * back as `onFileAction` / `onPasteCitation`. */
    showFileMenu(payload: {
      relPath: string
      kind: 'file' | 'directory'
      selectionCount?: number
    }): Promise<Result<null>>
    /** A choice from the file tree's context menu, done in the renderer (it
     * owns the tabs and the tree): `open` opens the file in a new tab (a
     * folder expands in the tree), `openExternal` hands it to the default app. */
    onFileAction(callback: (payload: FileMenuAction) => void): () => void
    /** The note editor currently open, so the native text context menu can
     * offer "Paste as citation" (inserted at the caret); `null` clears it. */
    setCitationPasteTarget(payload: { relPath: string } | null): Promise<Result<null>>
    /** A "Paste as citation" chosen from a native context menu: the note, and
     * whether it goes at the caret (the open editor) or at the end (the tree). */
    onPasteCitation(callback: (payload: { relPath: string; atCaret: boolean }) => void): () => void
  }
  dialog: {
    pickDirectory(): Promise<string | null>
  }
  vault: {
    list(): Promise<Result<VaultListResult>>
    createExisting(payload: { path: string }): Promise<Result<VaultSummary>>
    createNew(payload: { name: string; parentPath: string }): Promise<Result<VaultSummary>>
    open(payload: { id: string }): Promise<Result<OpenVaultResult>>
    rename(payload: { id: string; name: string }): Promise<Result<VaultSummary>>
    remove(payload: { id: string; deleteFromDisk: boolean }): Promise<Result<null>>
    relink(payload: { id: string; newPath: string }): Promise<Result<VaultSummary>>
    revealInFileManager(payload: { id: string }): Promise<Result<null>>
    saveSession(payload: { id: string; session: VaultSession }): Promise<Result<null>>
    readTree(payload: { id: string }): Promise<Result<VaultTree>>
    /** Moves (or renames) a file or folder to the full vault-relative path
     * `to`, which must be free — a drag in the file tree. */
    move(payload: { id: string; from: string; to: string }): Promise<Result<{ relPath: string }>>
    /** Opens a vault file or folder in the system's default app. */
    openPath(payload: { id: string; relPath: string }): Promise<Result<null>>
    /** Moves a vault file or folder to the system Trash (recoverable). */
    trash(payload: { id: string; relPath: string }): Promise<Result<null>>
    readFile(payload: { id: string; relPath: string }): Promise<Result<Uint8Array>>
    writeFile(payload: { id: string; relPath: string; data: Uint8Array }): Promise<Result<null>>
    /** Stores a file under the vault's attachments folder (a name clash gets a
     * `-2`, `-3`… suffix) and returns its vault-relative path: copied from
     * `absPath` (a file from the computer) or written from `data` (pasted). */
    importFile(payload: {
      id: string
      name: string
      absPath?: string
      data?: Uint8Array
    }): Promise<Result<{ relPath: string }>>
    resolvePdfRef(payload: { id: string; ref: string }): Promise<Result<PdfRefResolution>>
    revealPath(payload: { absPath: string }): Promise<Result<null>>
  }
}
