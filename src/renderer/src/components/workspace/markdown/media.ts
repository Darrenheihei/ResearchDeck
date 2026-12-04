/**
 * Images and videos embedded in notes: how the file refers to them and how
 * the editor loads them.
 *
 * In the file an embed is Markdown's image syntax for both kinds —
 * `![caption](attachments/clip.mp4)` — the way Obsidian writes media (a video
 * is told from an image by its extension). A resized embed carries Obsidian's
 * size suffix (`![caption|300](…)`, pixels) and a left/right-aligned one has
 * its line wrapped in `<div align="…">`, as equations do. A vault file is
 * referenced by its
 * vault-relative path, a remote one by its URL, a file outside the vault by
 * its `file://` URL. Inside the editor a block's `url` is what the element can
 * load: a remote URL as is, a vault file through
 * `researchdeck://vault/<id>/<path>` (vaultProtocol.ts), which the main
 * process serves with the right content type and byte ranges, so a video can
 * seek, and an external file through `researchdeck://external/<path>`. A file
 * brought in from the computer is copied or moved — as chosen when it is
 * brought in — into the `assets` folder next to the note when the vault has
 * one, otherwise into the vault's `attachments/` folder (`vault:importFile`),
 * or referenced where it is. A file dragged from the vault's own file tree is
 * referenced where it is, not copied.
 */

import { ATTACHMENTS_DIR, type ImportMode } from '@shared/types'

export { ATTACHMENTS_DIR }

type MediaProps = Record<string, unknown> | undefined

const VAULT_URL_RE = /^researchdeck:\/\/vault\/([^/]+)\/(.+)$/
/** The editor's URL for a file outside every vault, referenced where it is. */
const EXTERNAL_URL_RE = /^researchdeck:\/\/external\/(.+)$/
/** How the file refers to an external file: by its `file://` URL. */
const FILE_URL_RE = /^file:\/\//i
const REMOTE_URL_RE = /^(?:https?:|data:|blob:)/i
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i

/** The URL the editor loads a vault file from. */
export function vaultMediaUrl(vaultId: string, relPath: string): string {
  return `researchdeck://vault/${vaultId}/${relPath.split('/').map(encodeURIComponent).join('/')}`
}

/** The URL the editor loads an external file from (served by the vault
 * protocol's `external` host). */
export function externalMediaUrl(fileUrl: string): string {
  return `researchdeck://external/${encodeURIComponent(fileUrl)}`
}

/** The reference the file holds for a block's url: a vault URL back to its
 * relative path, an external one back to its `file://` URL; anything else (a
 * remote URL) as is. */
export function mediaRef(url: string): string {
  const vault = VAULT_URL_RE.exec(url)
  if (vault !== null) return vault[2].split('/').map(decodeURIComponent).join('/')
  const external = EXTERNAL_URL_RE.exec(url)
  if (external !== null) return decodeURIComponent(external[1])
  return url
}

/** Hides the editor's drop cursor (ProseMirror's blue line) after a drop our
 * handlers claimed before the editor saw it — the cursor normally goes away
 * on that drop; a `dragend` reaching the editor does the same. */
export function dismissDropCursor(anchor: Element): void {
  anchor
    .closest('.bn-editor')
    ?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true }))
}

/** Whether a reference points at a video (by extension, as Obsidian reads it). */
export function isVideoRef(url: string): boolean {
  return VIDEO_EXT_RE.test(url.split(/[?#]/)[0])
}

/** Horizontal placement of a media block on its line. */
export type MediaAlign = 'left' | 'center' | 'right'
const MEDIA_ALIGNS: readonly MediaAlign[] = ['left', 'center', 'right']

/** A media block's alignment, `center` when it is none of the three. */
export function mediaAlign(block: { props?: { align?: unknown } }): MediaAlign {
  const align = block.props?.align
  return typeof align === 'string' && (MEDIA_ALIGNS as readonly string[]).includes(align)
    ? (align as MediaAlign)
    : 'center'
}

/** A media block's width in pixels; 0 for its natural size (up to the column). */
export function mediaWidth(block: { props?: { width?: unknown } }): number {
  const width = block.props?.width
  return typeof width === 'number' && width > 0 ? Math.round(width) : 0
}

/** Obsidian's size suffix on an image's alt text: `|300`, or `|300x200` (the
 * height is ignored, the aspect ratio is kept). */
const ALT_SIZE_RE = /\|(\d+)(?:x\d+)?\s*$/

/** An image's alt text as caption and width: the size suffix read, the rest
 * the caption (`![Caption|300](…)`). */
export function parseMediaAlt(alt: string): { caption: string; width: number } {
  const size = ALT_SIZE_RE.exec(alt)
  if (size === null) return { caption: alt, width: 0 }
  return { caption: alt.slice(0, size.index), width: Number(size[1]) }
}

/** An image or video block as `![caption|W](ref)`, Obsidian's size syntax
 * (the `|W` only when a width is set). */
export function mediaToMarkdown(block: { props?: MediaProps }): string {
  const url = typeof block.props?.['url'] === 'string' ? block.props['url'] : ''
  const width = mediaWidth(block as { props?: { width?: unknown } })
  // A `|` would read as the size separator; `[`/`]` would end the alt text.
  const caption = typeof block.props?.['caption'] === 'string' ? block.props['caption'] : ''
  const alt = `${caption
    .replace(/[[\]\n]/g, '')
    .replace(/\|/g, '/')
    .trim()}${width > 0 ? `|${width}` : ''}`
  const ref = mediaRef(url).replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29')
  return `![${alt}](${ref})`
}

/** A media block as markdown: the plain form when centered, a left/right-
 * aligned one inside the `<div align="…">` wrapper (as for equations). */
export function mediaBlockToMarkdown(block: { props?: MediaProps }): string {
  const md = mediaToMarkdown(block)
  const align = mediaAlign(block as { props?: { align?: unknown } })
  return align === 'center' ? md : `<div align="${align}">\n\n${md}\n\n</div>`
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|tiff?)$/i

/** What kind of block a file is: by its MIME type, else by its extension (some
 * video containers report none); null for anything that is not media. */
export function mediaKindFor(file: { type: string; name: string }): 'image' | 'video' | null {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type.startsWith('video/')) return 'video'
  const name = file.name.split(/[?#]/)[0]
  if (IMAGE_EXT_RE.test(name)) return 'image'
  if (VIDEO_EXT_RE.test(name)) return 'video'
  return null
}

/** What a drag carries that a media block can embed: an OS file (stored in
 * the vault first, then embedded) or a file already in the vault, dragged
 * from the file tree as `application/x-rd-vault-path` (referenced where it
 * is). Images and videos only. */
export type MediaDrop =
  | { source: 'file'; file: File; kind: 'image' | 'video' }
  | { source: 'vault'; relPath: string; kind: 'image' | 'video' }

const VAULT_PATH_TYPE = 'application/x-rd-vault-path'

/** Whether a drag could carry media: files, or a vault path. The kinds are
 * only known once dropped (`mediaDrops`); this is the cheap check for
 * `dragover`. */
export function isMediaDrag(
  dataTransfer: DataTransfer | null | undefined
): dataTransfer is DataTransfer {
  return (
    dataTransfer !== null &&
    dataTransfer !== undefined &&
    (dataTransfer.types.includes('Files') || dataTransfer.types.includes(VAULT_PATH_TYPE))
  )
}

/** The media a drop carries, in drag order. */
export function mediaDrops(dataTransfer: DataTransfer): MediaDrop[] {
  const out: MediaDrop[] = []
  for (const file of Array.from(dataTransfer.files)) {
    const kind = mediaKindFor(file)
    if (kind !== null) out.push({ source: 'file', file, kind })
  }
  if (out.length === 0 && dataTransfer.types.includes(VAULT_PATH_TYPE)) {
    const relPath = dataTransfer.getData(VAULT_PATH_TYPE)
    const kind = mediaKindFor({ type: '', name: relPath })
    if (relPath !== '' && kind !== null) out.push({ source: 'vault', relPath, kind })
  }
  return out
}

/** What a drag or paste carries that cannot be embedded — OS files that are
 * neither images nor videos, or a vault path that is not one — by name. Such
 * files must be turned away before BlockNote sees them: its generic file block
 * accepts anything and would quietly upload the file into the vault. */
export function unsupportedDropNames(dataTransfer: DataTransfer): string[] {
  const out: string[] = []
  for (const file of Array.from(dataTransfer.files)) {
    if (mediaKindFor(file) === null) out.push(file.name)
  }
  if (dataTransfer.files.length === 0 && dataTransfer.types.includes(VAULT_PATH_TYPE)) {
    const relPath = dataTransfer.getData(VAULT_PATH_TYPE)
    if (relPath !== '' && mediaKindFor({ type: '', name: relPath }) === null) {
      out.push(relPath.slice(relPath.lastIndexOf('/') + 1))
    }
  }
  return out
}

/** The notification for files that were turned away. */
export function unsupportedDropMessage(names: string[]): string {
  const what = names.length === 1 ? `"${names[0]}"` : `${names.length} files`
  return `Can’t embed ${what} — only images and videos can be embedded in a note.`
}

/** The vault path behind a file's media reference: Markdown's destination is
 * percent-encoded as Obsidian writes it (`attachments/my%20pic.png`, what
 * `mediaToMarkdown` produces); a malformed escape is kept as written. */
export function decodeMediaRef(ref: string): string {
  try {
    return decodeURIComponent(ref)
  } catch {
    return ref
  }
}

/**
 * After a markdown load: media blocks hold the URL the editor can load (a
 * relative path becomes a vault URL), and an `image` block whose reference is
 * a video becomes a `video` block — the markdown parser only knows `<img>`.
 * Nested children included.
 */
export function normalizeMediaBlocks(
  blocks: Array<Record<string, unknown>>,
  vaultId: string
): void {
  for (const block of blocks) {
    const props = block.props as MediaProps
    if ((block.type === 'image' || block.type === 'video') && props !== undefined) {
      const url = typeof props.url === 'string' ? props.url : ''
      // An external file, referenced by its `file://` URL: loaded through the
      // vault protocol. Decoded first, as the reference is encoded in the file.
      if (FILE_URL_RE.test(url)) {
        props.url = externalMediaUrl(decodeMediaRef(url))
      } else if (url !== '' && !REMOTE_URL_RE.test(url) && !VAULT_URL_RE.test(url)) {
        // Decoded first: the reference is encoded in the file, and the vault
        // URL encodes it again — a space saved as `%20` would otherwise be
        // looked for under the literal name `%20`.
        props.url = vaultMediaUrl(vaultId, decodeMediaRef(url))
      }
      if (block.type === 'image' && isVideoRef(url)) block.type = 'video'
    }
    if (Array.isArray(block.children)) {
      normalizeMediaBlocks(block.children as Array<Record<string, unknown>>, vaultId)
    }
  }
}

/** Brings a file the editor embeds into the note and returns the URL the
 * editor loads it from, by `mode` (see `ImportMode`): a copy is stored next to
 * `noteRelPath` — the note receiving it — in its `assets` folder when the vault
 * has one, otherwise under the vault's attachments folder; a move is stored
 * the same way and leaves its current location; a reference stores nothing
 * and links to the file where it is (`vault:referenceFile`). A file from the
 * computer — dropped in or picked — is handled by path, which Electron
 * resolves for a `File` (no bytes through the renderer, so a video costs
 * nothing); pasted image data has no path, travels as bytes, and can only be
 * stored. */
export async function importMediaFile(
  vaultId: string,
  file: File,
  noteRelPath: string,
  mode: ImportMode
): Promise<string> {
  const absPath = window.fileBridge.getPathForFile(file)
  if (mode === 'reference' && absPath !== '') {
    const ref = await window.api.vault.referenceFile({ absPath })
    if (!ref.ok) throw new Error(ref.error.message)
    return externalMediaUrl(ref.data.fileUrl)
  }
  const res =
    absPath !== ''
      ? await window.api.vault.importFile({
          id: vaultId,
          name: file.name,
          noteRelPath,
          mode: mode === 'move' ? 'move' : 'copy',
          absPath
        })
      : await window.api.vault.importFile({
          id: vaultId,
          name: file.name,
          noteRelPath,
          data: new Uint8Array(await file.arrayBuffer())
        })
  if (!res.ok) throw new Error(res.error.message)
  return vaultMediaUrl(vaultId, res.data.relPath)
}
