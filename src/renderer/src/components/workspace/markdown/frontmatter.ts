/**
 * Minimal YAML frontmatter handling: extracts the leading `---` … `---` block
 * into flat key/value pairs (scalars or string lists) for the properties
 * panel, and returns the remaining note body.
 *
 * Supported value forms:
 *   key: value            → scalar (quotes stripped)
 *   key: [a, b]           → list
 *   key:                  → list fed by following `  - item` lines
 *     - item
 * Deeper nesting is skipped. Unknown shapes degrade to plain text.
 */

export type FrontmatterValue = string | string[]
export type FrontmatterData = Record<string, FrontmatterValue>

function cleanScalar(value: string): string {
  const t = value.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

export function parseFrontmatter(content: string): { data: FrontmatterData; body: string } {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return { data: {}, body: content }
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  if (close === -1) return { data: {}, body: content }

  const data: FrontmatterData = {}
  let currentKey: string | null = null
  for (const raw of lines.slice(1, close)) {
    const line = raw.trimEnd()
    if (line.trim() === '') continue

    const listItem = /^[ \t]+-[ \t]?(.*)$/.exec(line)
    if (listItem !== null && currentKey !== null) {
      const existing = data[currentKey]
      const list: string[] = Array.isArray(existing) ? existing : []
      if (!Array.isArray(existing) && existing !== undefined && existing !== '') {
        list.push(existing)
      }
      list.push(cleanScalar(listItem[1] ?? ''))
      data[currentKey] = list
      continue
    }

    if (/^[ \t]/.test(line)) continue
    const sep = line.indexOf(':')
    if (sep === -1) continue
    const key = line.slice(0, sep).trim()
    if (key === '') continue
    currentKey = key
    const value = line.slice(sep + 1).trim()
    if (value === '') {
      data[key] = []
    } else if (value.startsWith('[') && value.endsWith(']')) {
      const inner = value.slice(1, -1).trim()
      data[key] = inner === '' ? [] : inner.split(',').map((v) => cleanScalar(v))
    } else {
      data[key] = cleanScalar(value)
    }
  }

  return { data, body: lines.slice(close + 1).join('\n') }
}
