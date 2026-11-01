import type { MdastNode } from './types'

/** Recursively turn single newlines in text nodes into hard breaks. */
export function hardenBreaks(node: MdastNode): void {
  const children = node.children
  if (!Array.isArray(children)) return
  const next: MdastNode[] = []
  for (const child of children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
      const parts = child.value.split('\n')
      parts.forEach((part, i) => {
        if (i > 0) next.push({ type: 'break' })
        const clean = part.endsWith('\r') ? part.slice(0, -1) : part
        if (clean !== '') next.push({ type: 'text', value: clean })
      })
    } else {
      hardenBreaks(child)
      next.push(child)
    }
  }
  node.children = next
}
