/**
 * Flattens text for PDF search: case-folded, with all whitespace removed, so a
 * phrase matches however the PDF spaces its words — line ends, kerning splits
 * and visually positioned word gaps carry no space characters in the page's
 * text stream, and the citation key (rebuilt from a visual selection) sees
 * them differently. Hyphens (hard, soft, non-breaking) are dropped along
 * with any whitespace right after them, so words hyphen-split across lines or
 * pages ("ro-bustly") match their unbroken form. The query is normalized the
 * same way, so typed hyphens ("well-known") and spacing still match. `map`
 * maps each normalized index back to its source index in `text`; a match's
 * raw range spans whatever the normalized view skipped, so its highlight
 * covers the whole passage, spaces included.
 *
 * Shared by the PDF viewer (which matches page text with it) and citation
 * entries (which measure a quote with it, so the viewer knows how far past
 * the search key the passage runs).
 */
export function normalizeForSearch(text: string): { norm: string; map: number[] } {
  let norm = ''
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    const raw = text[i]
    if (raw === '-' || raw === '\u00ad' || raw === '\u2011') {
      // Hyphenation join: drop the hyphen and any whitespace right after it.
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (j > i + 1) i = j - 1
      continue
    }
    if (/\s/.test(raw)) continue
    // One source char may fold to several (e.g. "İ" → "i̇"): map each of
    // them to the same source index so norm and map stay index-aligned.
    const low = raw.toLowerCase()
    norm += low
    for (let k = 0; k < low.length; k++) map.push(i)
  }
  return { norm, map }
}
