import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dialog, ipcMain, shell, clipboard, ClipboardItem, BrowserWindow, Menu } from 'electron'
import { ASSETS_DIR, ATTACHMENTS_DIR } from '@shared/types'
import type { AppSettings, PdfCitationPayload, Result, VaultErrorCode } from '@shared/types'
import { encodeCitationHtml, sanitizeCitationPayload } from '@shared/citation'
import { fileMenuTemplate } from './menus/fileMenu'
import { isTheme, readSettings, writeSettings } from './storage/appSettings'
import { isValidRelPath } from './storage/sessionStore'
import {
  VaultOpError,
  createNewVault,
  createVaultFromExisting,
  getDefaultVaultParent,
  listVaults,
  openVault,
  relinkVault,
  revealVaultInFileManager,
  removeVault,
  renameVault,
  saveSessionForVault
} from './storage/vaultManager'
import { scanVaultTree } from './fs/treeScanner'
import { VaultWatcher } from './fs/vaultWatcher'
import { readRegistry, type RegistryVault } from './storage/vaultRegistry'

/** The vault being watched so its tree follows the disk — the one last opened
 * (see `vault:open`). */
let vaultWatcher: VaultWatcher | null = null

function ok<T>(data: T): Result<T> {
  return { ok: true, data }
}

function fail(code: VaultErrorCode, message: string): Result<never> {
  return { ok: false, error: { code, message } }
}

/**
 * The PDF viewer's current text selection, when it can be cited — set by the
 * renderer on every selection change (cleared with `null`). Read by the
 * window's context menu (index.ts) to offer "Copy as citation".
 */
let pdfCitation: PdfCitationPayload | null = null

export function getPdfCitation(): PdfCitationPayload | null {
  return pdfCitation
}

/** The note whose editor is open: the window's text context menu offers "Paste
 * as citation" (at the caret) while one is set (see index.ts). */
let citationPasteTarget: string | null = null

export function getCitationPasteTarget(): string | null {
  return citationPasteTarget
}

/** "Copy as citation": the citation as HTML on the clipboard (the payload in a
 * marker span, decoded by the note editor's paste handler) with the passage as
 * plain text for any other paste target. */
export function copyPdfCitationToClipboard(): void {
  if (pdfCitation === null) return
  void clipboard.write([
    new ClipboardItem({
      'text/plain': pdfCitation.quote,
      'text/html': encodeCitationHtml(pdfCitation)
    })
  ])
}

/** The text of flavor `mime` among the clipboard items read, or '' when the
 * clipboard does not carry it. */
async function clipboardFlavor(items: Electron.ClipboardItem[], mime: string): Promise<string> {
  const item = items.find((candidate) => candidate.types.includes(mime))
  if (item === undefined) return ''
  try {
    const data = await item.getType(mime)
    // Only the bookmark flavor resolves to something other than a Blob.
    return data instanceof Blob ? await data.text() : ''
  } catch {
    return ''
  }
}

async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await fn())
  } catch (err) {
    if (err instanceof VaultOpError) return fail(err.code, err.message)
    const message = err instanceof Error ? err.message : String(err)
    console.error('[ipc] Unhandled error:', err)
    return fail('UNKNOWN', message)
  }
}

function asRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) {
    throw new VaultOpError('INVALID_INPUT', 'Malformed request payload.')
  }
  return payload as Record<string, unknown>
}

function asString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') {
    throw new VaultOpError('INVALID_INPUT', `Missing or invalid "${key}" in request.`)
  }
  return value
}

/** A file name usable as a vault path segment (see `isValidRelPath`): the base
 * name only, without control characters or a leading dot, the stem capped at
 * 100 characters; `file` when nothing is left. The extension is kept. */
function attachmentFileName(name: string): string {
  // The base name, without control characters (a newline in a file name) or slashes.
  const base = [...basename(name.replace(/\\/g, '/'))]
    .filter((ch) => (ch.codePointAt(0) ?? 0) > 31 && ch !== '/')
    .join('')
  const ext = extname(base).replace(/\.+$/, '')
  const stem = basename(base, ext).replace(/^\.+/, '').replace(/\.+$/, '').trim().slice(0, 100)
  return `${stem === '' ? 'file' : stem}${ext}`
}

/** A file of a registered vault, by `{ id, relPath }`: the vault's absolute
 * root and the file's absolute path, both validated — the path must be a safe
 * relative one that stays inside the vault. */
async function resolveVaultPath(payload: unknown): Promise<{ root: string; absPath: string }> {
  const record = asRecord(payload)
  const id = asString(record, 'id')
  const relPath = asString(record, 'relPath')
  if (!isValidRelPath(relPath)) throw new VaultOpError('INVALID_INPUT', 'Invalid vault file path.')
  const registry = await readRegistry()
  const vault = registry.vaults.find((v) => v.id === id)
  if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
  const root = resolve(vault.path)
  const absPath = resolve(root, relPath)
  if (!absPath.startsWith(root + sep)) {
    throw new VaultOpError('INVALID_INPUT', 'Path escapes the vault root.')
  }
  return { root, absPath }
}

/** Where a file embedded in a note is stored (vault-relative): the `assets`
 * folder next to the note when the vault has one there — the per-paper layout,
 * a paper's folder holding its notes and an `assets` folder — otherwise the
 * vault's attachments folder, created when missing. The `assets` folder is
 * never created: a note without one keeps the default. */
async function mediaImportFolder(root: string, noteRelPath: unknown): Promise<string> {
  if (isValidRelPath(noteRelPath)) {
    const slash = noteRelPath.lastIndexOf('/')
    const folder = slash === -1 ? ASSETS_DIR : `${noteRelPath.slice(0, slash)}/${ASSETS_DIR}`
    const isDir = await fsp
      .stat(resolve(root, folder))
      .then((stat) => stat.isDirectory())
      .catch(() => false)
    if (isDir) return folder
  }
  await fsp.mkdir(resolve(root, ATTACHMENTS_DIR), { recursive: true })
  return ATTACHMENTS_DIR
}

/** Moves a file, across volumes too: a rename works within one, elsewhere
 * (EXDEV) the file is copied and the original removed. */
async function moveFile(source: string, target: string): Promise<void> {
  try {
    await fsp.rename(source, target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fsp.copyFile(source, target)
    await fsp.unlink(source)
  }
}

/** A reference's location before touching the file system: a URI (a web page,
 * `mailto:`, … — never resolved against the vault folder), or a path —
 * absolute, `~`-relative, or relative to the vault root, which must then stay
 * inside it. A single letter before the colon is a Windows drive, not a
 * scheme; a protocol-relative `//host/…` link is a web page. */
async function locateRef(
  vault: RegistryVault,
  ref: string
): Promise<{ kind: 'url'; url: string } | { kind: 'path'; root: string; candidate: string }> {
  if (/^(?![a-zA-Z]:)[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.startsWith('//')) {
    return { kind: 'url', url: ref.startsWith('//') ? `https:${ref}` : ref }
  }
  const root = resolve(vault.path)
  const looksAbsolute = /^([a-zA-Z]:[\\/]|~|\/)/.test(ref)
  let candidate: string
  if (looksAbsolute) {
    candidate = resolve(ref.startsWith('~') ? homedir() + ref.slice(1) : ref)
  } else {
    candidate = resolve(root, ref.replace(/\\/g, '/'))
    if (!candidate.startsWith(root + sep)) {
      throw new VaultOpError('INVALID_INPUT', 'Path escapes the vault root.')
    }
  }
  return { kind: 'path', root, candidate }
}

export function registerIpcHandlers(): void {
  ipcMain.handle('app:getSettings', () => wrap(readSettings))

  // Raw bytes of a file inside a registered vault (PDF viewer etc.). Typed
  // arrays cross IPC via structured clone — no fetch/CORS/protocol involved.
  ipcMain.handle('vault:readFile', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const relPath = asString(record, 'relPath')
      if (!isValidRelPath(relPath))
        throw new VaultOpError('INVALID_INPUT', 'Invalid vault file path.')
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const root = resolve(vault.path)
      const absPath = resolve(root, relPath)
      if (!absPath.startsWith(root + sep))
        throw new VaultOpError('INVALID_INPUT', 'Path escapes the vault root.')
      return new Uint8Array(await fsp.readFile(absPath))
    })
  )

  // Overwrite a file inside a registered vault (e.g. Q&A checkbox toggles).
  ipcMain.handle('vault:writeFile', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const relPath = asString(record, 'relPath')
      const data = record.data
      if (!isValidRelPath(relPath))
        throw new VaultOpError('INVALID_INPUT', 'Invalid vault file path.')
      if (!(data instanceof Uint8Array))
        throw new VaultOpError('INVALID_INPUT', 'Missing or invalid "data" in request.')
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const root = resolve(vault.path)
      const absPath = resolve(root, relPath)
      if (!absPath.startsWith(root + sep))
        throw new VaultOpError('INVALID_INPUT', 'Path escapes the vault root.')
      await fsp.writeFile(absPath, data)
      return null
    })
  )

  // Store a file the editor embeds in a note (an image or a video dropped in,
  // picked or pasted) and return the path the note references it by: into the
  // `assets` folder next to the note when the vault has one, otherwise under
  // the vault's attachments folder (`mediaImportFolder`). A file from the
  // computer is copied from its path; pasted data is written. A clash with an
  // existing file gets a `-2`, `-3`… suffix rather than an overwrite.
  ipcMain.handle('vault:importFile', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const absPath = typeof record.absPath === 'string' ? record.absPath : undefined
      const data = record.data
      if (absPath === undefined && !(data instanceof Uint8Array)) {
        throw new VaultOpError('INVALID_INPUT', 'Missing or invalid "data" in request.')
      }
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const safe = attachmentFileName(asString(record, 'name'))
      const root = resolve(vault.path)
      const dir = await mediaImportFolder(root, record.noteRelPath)
      await fsp.mkdir(resolve(root, dir), { recursive: true })
      const ext = extname(safe)
      const stem = basename(safe, ext)
      let relPath = `${dir}/${safe}`
      for (let n = 2; ; n += 1) {
        const taken = await fsp
          .access(resolve(root, relPath))
          .then(() => true)
          .catch(() => false)
        if (!taken) break
        relPath = `${dir}/${stem}-${n}${ext}`
      }
      const target = resolve(root, relPath)
      if (absPath !== undefined) {
        // Moved when asked (the file leaves its current location), else copied.
        if (record.mode === 'move') await moveFile(absPath, target)
        else await fsp.copyFile(absPath, target)
      } else await fsp.writeFile(target, data as Uint8Array)
      return { relPath }
    })
  )

  // A file from outside every vault that a note references where it is: the
  // note links to it by its `file://` URL, and the vault protocol serves it to
  // the editor (`researchdeck://external/…`). Only an existing regular file.
  ipcMain.handle('vault:referenceFile', (_event, payload) =>
    wrap(async () => {
      const absPath = asString(asRecord(payload), 'absPath')
      const stat = await fsp.stat(absPath).catch(() => null)
      if (stat === null || !stat.isFile()) {
        throw new VaultOpError('NOT_FOUND', 'File not found.')
      }
      return { fileUrl: pathToFileURL(absPath).href }
    })
  )

  // Resolve a `PDF` frontmatter reference. A PDF that exists inside the
  // vault folder maps to { kind: 'vault' } — regardless of whether the
  // stored reference was written as a vault-relative or an absolute/~ path.
  // An existing path outside the vault maps to { kind: 'external' };
  // otherwise { kind: 'missing' }. An existing file that is not a PDF maps
  // to { kind: 'not-pdf' } (with `relPath` inside the vault, `absPath`
  // outside) — it can be opened or revealed, but not previewed. A URI (a web
  // page, `mailto:`, …) maps to { kind: 'url' } without touching the file
  // system — it is never resolved against the vault folder.
  ipcMain.handle('vault:resolvePdfRef', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const ref = asString(record, 'ref')
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const located = await locateRef(vault, ref)
      if (located.kind === 'url') return { kind: 'url', url: located.url }
      let isFile: boolean
      try {
        isFile = (await fsp.stat(located.candidate)).isFile()
      } catch {
        isFile = false
      }
      // Explicit containment check: does the existing file live inside the
      // vault folder? (Not merely whether the path string looked absolute.)
      const isPdf = located.candidate.toLowerCase().endsWith('.pdf')
      if (isFile && located.candidate.startsWith(located.root + sep)) {
        const relPath = relative(located.root, located.candidate).split(sep).join('/')
        return isPdf ? { kind: 'vault', relPath } : { kind: 'not-pdf', relPath }
      }
      if (!isFile) return { kind: 'missing' }
      return isPdf
        ? { kind: 'external', absPath: located.candidate }
        : { kind: 'not-pdf', absPath: located.candidate }
    })
  )

  // Where a link in a note points, for the context menu on such a link in the
  // editor (MarkdownViewer): a file or folder inside the vault, an existing
  // path outside it, a URI, or nothing — located as a reference is (above),
  // with folders counted.
  ipcMain.handle('vault:resolveLink', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const ref = asString(record, 'ref')
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const located = await locateRef(vault, ref)
      if (located.kind === 'url') return { kind: 'url', url: located.url }
      const stat = await fsp.stat(located.candidate).catch(() => null)
      if (stat === null) return { kind: 'missing' }
      const isDirectory = stat.isDirectory()
      if (located.candidate.startsWith(located.root + sep)) {
        const relPath = relative(located.root, located.candidate).split(sep).join('/')
        return { kind: 'vault', relPath, isDirectory }
      }
      return { kind: 'external', absPath: located.candidate, isDirectory }
    })
  )

  // Reveal an absolute path in the OS file manager (Finder/Explorer).
  ipcMain.handle('vault:revealPath', (_event, payload) =>
    wrap(async () => {
      const absPath = asString(asRecord(payload), 'absPath')
      await shell.showItemInFolder(absPath)
      return null
    })
  )

  // Move (or rename) a file or folder within a vault — a drag in the file
  // tree. `to` is the full new path: it must be free, a folder can't move
  // into itself, and both stay inside the vault. A rename that only changes
  // the case (Notes.md → notes.md) lands on the same file on a case-insensitive
  // disk, so that one is allowed.
  ipcMain.handle('vault:move', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const id = asString(record, 'id')
      const from = asString(record, 'from')
      const to = asString(record, 'to')
      if (!isValidRelPath(from) || !isValidRelPath(to)) {
        throw new VaultOpError('INVALID_INPUT', 'Invalid vault path.')
      }
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'Vault not found.')
      const root = resolve(vault.path)
      const fromAbs = resolve(root, from)
      const toAbs = resolve(root, to)
      for (const absPath of [fromAbs, toAbs]) {
        if (!absPath.startsWith(root + sep)) {
          throw new VaultOpError('INVALID_INPUT', 'Path escapes the vault root.')
        }
      }
      if (from === to) return { relPath: to }
      const fromStat = await fsp.stat(fromAbs).catch(() => null)
      if (fromStat === null) {
        throw new VaultOpError('NOT_FOUND', 'The file to move no longer exists.')
      }
      if (fromStat.isDirectory() && to.startsWith(`${from}/`)) {
        throw new VaultOpError('INVALID_INPUT', "A folder can't be moved into itself.")
      }
      if (from.toLowerCase() !== to.toLowerCase()) {
        const taken = await fsp
          .access(toAbs)
          .then(() => true)
          .catch(() => false)
        if (taken) {
          throw new VaultOpError('ALREADY_EXISTS', `“${basename(to)}” already exists there.`)
        }
      }
      await fsp.mkdir(dirname(toAbs), { recursive: true })
      await fsp.rename(fromAbs, toAbs)
      return { relPath: to }
    })
  )

  ipcMain.handle('app:setTheme', (_event, payload) =>
    wrap(async () => {
      const theme = asRecord(payload).theme
      if (!isTheme(theme))
        throw new VaultOpError('INVALID_INPUT', 'theme must be "light" or "dark".')
      const settings: AppSettings = { version: 1, theme }
      await writeSettings(settings)
      return settings
    })
  )

  ipcMain.handle('app:getDefaultVaultParent', () => wrap(getDefaultVaultParent))

  // Open http(s) URLs with the system default browser (never in-app).
  ipcMain.handle('app:openExternal', (_event, payload) =>
    wrap(async () => {
      const url = asString(asRecord(payload), 'url')
      if (!/^https?:\/\//i.test(url)) {
        throw new VaultOpError('INVALID_INPUT', 'Only http(s) URLs can be opened.')
      }
      await shell.openExternal(url)
      return null
    })
  )

  // The PDF viewer reports its text selection so the native context menu can
  // offer "Copy as citation" (see getPdfCitation / copyPdfCitationToClipboard).
  ipcMain.handle('app:setPdfCitation', (_event, payload) =>
    wrap(async () => {
      pdfCitation = payload === null ? null : sanitizeCitationPayload(payload)
      return null
    })
  )

  ipcMain.handle('app:setCitationPasteTarget', (_event, payload) =>
    wrap(async () => {
      citationPasteTarget = payload === null ? null : asString(asRecord(payload), 'relPath')
      return null
    })
  )

  // The clipboard's text flavors for the file tree's "Paste as citation": the
  // renderer's async clipboard API is permission-gated and focused-document
  // only, while Electron's clipboard reads the same flavors deterministically.
  ipcMain.handle('app:readClipboard', () =>
    wrap(async () => {
      const items = await clipboard.read()
      return { html: await clipboardFlavor(items, 'text/html'), text: await clipboard.readText() }
    })
  )

  // The native file menu at the pointer — on a row of the file tree, or on a
  // link in the open note (the renderer's contextmenu handlers suppress the
  // default one). Everything is done in the renderer — it owns the note
  // editors, the tabs and the tree — so each choice is sent back to it, with
  // the row and the count the menu was built for.
  ipcMain.handle('app:showFileMenu', (event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const relPath = asString(record, 'relPath')
      const kind = record.kind === 'directory' ? 'directory' : 'file'
      const selectionCount = typeof record.selectionCount === 'number' ? record.selectionCount : 1
      if (!isValidRelPath(relPath)) {
        throw new VaultOpError('INVALID_INPUT', 'Invalid vault file path.')
      }
      const window = BrowserWindow.fromWebContents(event.sender)
      const template = fileMenuTemplate(
        relPath,
        kind,
        process.platform,
        {
          onAction: (action) =>
            event.sender.send('app:fileAction', { action, relPath, kind, selectionCount }),
          onPasteCitation: () => event.sender.send('app:pasteCitation', { relPath, atCaret: false })
        },
        selectionCount
      )
      Menu.buildFromTemplate(template).popup({ window: window ?? undefined })
      return null
    })
  )

  // Open a vault file or folder in the system's default app.
  ipcMain.handle('vault:openPath', (_event, payload) =>
    wrap(async () => {
      const { absPath } = await resolveVaultPath(payload)
      const error = await shell.openPath(absPath)
      if (error !== '') throw new VaultOpError('UNKNOWN', error)
      return null
    })
  )

  // Move a vault file or folder to the system Trash — recoverable, unlike rm.
  ipcMain.handle('vault:trash', (_event, payload) =>
    wrap(async () => {
      const { absPath } = await resolveVaultPath(payload)
      if ((await fsp.stat(absPath).catch(() => null)) === null) {
        throw new VaultOpError('NOT_FOUND', 'The file no longer exists.')
      }
      await shell.trashItem(absPath)
      return null
    })
  )

  ipcMain.handle('dialog:pickDirectory', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose a vault folder',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('vault:list', () => wrap(listVaults))

  ipcMain.handle('vault:createExisting', (_event, payload) =>
    wrap(async () => createVaultFromExisting(asString(asRecord(payload), 'path')))
  )

  ipcMain.handle('vault:createNew', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      return createNewVault(asString(record, 'name'), asString(record, 'parentPath'))
    })
  )

  ipcMain.handle('vault:open', (_event, payload) =>
    wrap(async () => {
      const opened = await openVault(asString(asRecord(payload), 'id'))
      // From here on the tree follows the disk: one watcher, for the vault
      // just opened, replacing the previous one. Every rescanned tree goes to
      // all windows; the renderer keeps the ones for its active vault.
      vaultWatcher?.dispose()
      vaultWatcher = new VaultWatcher(opened.vault.id, opened.vault.path, opened.tree, (change) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('vault:treeChanged', change)
        }
      })
      return opened
    })
  )

  ipcMain.handle('vault:rename', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      return renameVault(asString(record, 'id'), asString(record, 'name'))
    })
  )

  ipcMain.handle('vault:remove', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const deleteFromDisk = record.deleteFromDisk === true
      const id = asString(record, 'id')
      const removed = await removeVault(id, deleteFromDisk)
      // Its folder may be gone: nothing left to watch.
      if (vaultWatcher !== null && vaultWatcher.id === id) {
        vaultWatcher.dispose()
        vaultWatcher = null
      }
      return removed
    })
  )

  ipcMain.handle('vault:relink', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      return relinkVault(asString(record, 'id'), asString(record, 'newPath'))
    })
  )

  ipcMain.handle('vault:revealInFileManager', (_event, payload) =>
    wrap(async () => revealVaultInFileManager(asString(asRecord(payload), 'id')))
  )

  ipcMain.handle('vault:saveSession', (_event, payload) =>
    wrap(async () => {
      const record = asRecord(payload)
      const session = record.session
      if (typeof session !== 'object' || session === null) {
        throw new VaultOpError('INVALID_INPUT', 'Missing session payload.')
      }
      return saveSessionForVault(
        asString(record, 'id'),
        session as Parameters<typeof saveSessionForVault>[1]
      )
    })
  )

  ipcMain.handle('vault:readTree', (_event, payload) =>
    wrap(async () => {
      const id = asString(asRecord(payload), 'id')
      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === id)
      if (!vault) throw new VaultOpError('NOT_REGISTERED', 'This vault is not registered.')
      return scanVaultTree(vault.path)
    })
  )
}
