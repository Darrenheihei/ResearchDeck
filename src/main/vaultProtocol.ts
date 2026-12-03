import { promises as fsp } from 'node:fs'
import { resolve, sep } from 'node:path'
import { protocol } from 'electron'
import { readRegistry } from './storage/vaultRegistry'
import { isValidRelPath } from './storage/sessionStore'

const SCHEME = 'researchdeck'
const HOST = 'vault'

/** Must be called before the app is ready. */
export function registerVaultSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ])
}

/**
 * Builds a CORS-approved response. The renderer fetches these URLs from a
 * different origin (http://localhost in dev, file:// in prod), so every
 * response — including errors — must carry an ACAO header or Chromium's
 * network stack hides it from fetch (pdf.js would see "status 0").
 */
function respond(
  body: string | Uint8Array,
  status: number,
  type?: string,
  extra?: Record<string, string>
): Response {
  const headers: Record<string, string> = { 'access-control-allow-origin': '*' }
  if (type) headers['content-type'] = type
  if (typeof body !== 'string') headers['content-length'] = String(body.byteLength)
  return new Response(body as BodyInit, { status, headers: { ...headers, ...extra } })
}

/** Content types by extension for what the editor shows: PDFs, images, videos. */
const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg'
}

function mimeTypeFor(relPath: string): string {
  const ext = relPath.toLowerCase().split('.').pop() ?? ''
  return MIME_TYPES[ext] ?? 'application/octet-stream'
}

/** Serves files from inside registered vaults to the renderer: researchdeck://vault/<vaultId>/<relPath>. */
export function registerVaultProtocolHandler(): void {
  protocol.handle(SCHEME, async (request) => {
    let handle: Awaited<ReturnType<typeof fsp.open>> | null = null
    try {
      const url = new URL(request.url)
      if (url.host !== HOST) return respond('not found', 404)

      const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (segments.length < 2) return respond('not found', 404)
      const [vaultId, ...relSegments] = segments
      const relPath = relSegments.join('/')
      if (!isValidRelPath(relPath)) return respond('forbidden', 403)

      const registry = await readRegistry()
      const vault = registry.vaults.find((v) => v.id === vaultId)
      if (!vault) return respond('not found', 404)

      const root = resolve(vault.path)
      const absPath = resolve(root, relPath)
      if (!absPath.startsWith(root + sep)) return respond('forbidden', 403)

      handle = await fsp.open(absPath, 'r')
      const { size } = await handle.stat()
      const type = mimeTypeFor(relPath)
      // A media element asks for byte ranges to seek: serve just that slice.
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '')
      if (range !== null) {
        const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1])
        const end =
          range[1] !== '' && range[2] !== '' ? Math.min(Number(range[2]), size - 1) : size - 1
        if (start >= size || end < start) {
          return respond('range not satisfiable', 416, 'text/plain', {
            'content-range': `bytes */${size}`
          })
        }
        const length = end - start + 1
        const slice = new Uint8Array(length)
        await handle.read(slice, 0, length, start)
        return respond(slice, 206, type, {
          'content-range': `bytes ${start}-${end}/${size}`,
          'accept-ranges': 'bytes'
        })
      }
      const data = new Uint8Array(size)
      await handle.read(data, 0, size, 0)
      return respond(data, 200, type, { 'accept-ranges': 'bytes' })
    } catch (err) {
      return respond(err instanceof Error ? err.message : 'error', 404)
    } finally {
      await handle?.close()
    }
  })
}
