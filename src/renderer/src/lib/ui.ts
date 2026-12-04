import type { PdfRefResolution } from '@shared/types'

export const btnPrimary =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50'

export const btnGhost =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-50'

export const btnDanger =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-danger px-3.5 py-2 text-sm font-medium text-white transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50'

export const btnIcon =
  'inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-surface-raised hover:text-ink'

export const inputCls =
  'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-soft focus:border-accent focus:outline-none'

export function humanSize(bytes: number | undefined): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unitIndex = -1
  do {
    value /= 1024
    unitIndex++
  } while (value >= 1024 && unitIndex < units.length - 1)
  return `${value.toFixed(1)} ${units[unitIndex]}`
}

/** Last segment of a vault-relative POSIX path. */
export function baseName(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx === -1 ? relPath : relPath.slice(idx + 1)
}

/** True if the vault-relative path points at a PDF file. */
export function isPdfFile(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.pdf')
}

/** True if the path points at a Markdown file. */
export function isMarkdownFile(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.md')
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|tiff?)$/i
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i

/** True if the path points at an image file, by extension. */
export function isImageFile(relPath: string): boolean {
  return IMAGE_EXT_RE.test(relPath)
}

/** True if the path points at a video file, by extension. */
export function isVideoFile(relPath: string): boolean {
  return VIDEO_EXT_RE.test(relPath)
}

/** A file's extension in capitals without the dot — the label its file icon
 * carries ("PNG", "MOV"); empty when there is none. */
export function fileExtLabel(relPath: string): string {
  const name = relPath.split(/[?#]/)[0]
  const idx = name.lastIndexOf('.')
  const ext = idx === -1 ? '' : name.slice(idx + 1)
  return /^[a-z0-9]+$/i.test(ext) ? ext.toUpperCase() : ''
}

/** The absolute path to reveal in the OS file manager for a resolved
 * reference that can't be previewed in-app (a file outside the vault,
 * whether or not it is a PDF); null when there is nothing to reveal. */
export function revealablePath(resolved: PdfRefResolution): string | null {
  if (resolved.kind === 'external') return resolved.absPath
  if (resolved.kind === 'not-pdf') return resolved.absPath ?? null
  return null
}

/** Formats an absolute path with a shortened middle for narrow UI. */
export function shortenPath(path: string, max = 64): string {
  if (path.length <= max) return path
  return `${path.slice(0, 24)}…${path.slice(-(max - 25))}`
}
