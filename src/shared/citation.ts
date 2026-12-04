import type { PdfCitationPayload } from './types'

/**
 * Citation clipboard codec, shared by the main process ("Copy as citation"
 * writes it) and the renderer (the note editor's paste handler reads it).
 *
 * The payload travels as an empty `<span data-rd-citation="…">` in the
 * clipboard's `text/html`, with the JSON percent-encoded in the attribute —
 * `encodeURIComponent` leaves no quotes or ampersands, so the value is safe
 * in a double-quoted attribute. Pasting into any other app just yields the
 * `text/plain` quote; pasting into a note inserts a citation.
 */
const CITATION_ATTR_RE = /data-rd-citation="([^"]*)"/

export function encodeCitationHtml(payload: PdfCitationPayload): string {
  return `<span data-rd-citation="${encodeURIComponent(JSON.stringify(payload))}"></span>`
}

/** The citation carried by pasted HTML, or null when there is none. */
export function decodeCitationHtml(html: string): PdfCitationPayload | null {
  const match = CITATION_ATTR_RE.exec(html.replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
  if (match === null) return null
  try {
    return sanitizeCitationPayload(JSON.parse(decodeURIComponent(match[1])))
  } catch {
    return null
  }
}

/** A payload with only well-formed fields, or null. */
export function sanitizeCitationPayload(value: unknown): PdfCitationPayload | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const pdf = record['pdf']
  const page = record['page']
  const quote = record['quote']
  if (typeof pdf !== 'string' || pdf === '' || !/\.pdf$/i.test(pdf)) return null
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return null
  return { pdf, page, quote: typeof quote === 'string' ? quote : '' }
}
