import type { ReactNode } from 'react'

/**
 * Pluggable custom syntax inside Markdown files ("data types").
 *
 * A data type is a self-contained module: a detector that claims matching
 * mdast nodes (stripping its marker syntax from the AST) and a renderer that
 * draws the claimed node. See `registry.tsx` for how they are wired into
 * react-markdown, and `dataTypes/` for the registered modules.
 */

/** Minimal mdast node shape used by detectors. */
export interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
  data?: {
    /** Render as this hast tag instead of the default one. */
    hName?: string
    /** Extra HTML attributes merged onto the rendered element. */
    hProperties?: Record<string, unknown>
  }
}

export interface MarkdownDataTypeSpec<P, S = undefined> {
  /** Unique id, stamped onto claimed nodes as `data-md-dt`. */
  id: string
  /** mdast node type the detector runs on (e.g. `'blockquote'`, `'code'`). */
  nodeType: string
  /**
   * Render the node as this hast tag instead of the node type's default one.
   * The dispatcher component is mounted on this tag, so plain (unclaimed)
   * nodes of the original tag keep their default rendering. Note that mdast
   * type names and hast tag names can differ (a `paragraph` renders as `p` —
   * mapped automatically; set `hastTag` to override).
   */
  hastTag?: string
  /**
   * Create per-render state (e.g. a question-numbering counter). Called once
   * per file render; the instance is handed to every `claim` call.
   */
  createState?: () => S
  /**
   * Try to claim the node. Mutate it (and, if needed, its siblings via
   * `parent`) in place to strip the marker syntax and return a
   * JSON-serializable payload, or `null` to pass. The payload is handed back
   * to `render`.
   */
  claim: (node: MdastNode, parent: MdastNode | null | undefined, state: S) => P | null
  /** Render the claimed node: payload from `claim` + remaining children. */
  render: (payload: P, children: ReactNode) => ReactNode
}

/**
 * Type-erased data type as stored in the registry. `render` takes `never` so
 * heterogeneous payloads stay sound; `defineDataType` does the erasure.
 */
export type AnyMarkdownDataType = {
  id: string
  nodeType: string
  hastTag?: string
  createState?: () => unknown
  claim: (node: MdastNode, parent?: MdastNode | null, state?: unknown) => unknown
  render: (payload: never, children: ReactNode) => ReactNode
}

/** Define a data type with full payload/state type safety inside the module. */
export function defineDataType<P, S = undefined>(
  spec: MarkdownDataTypeSpec<P, S>
): AnyMarkdownDataType {
  return {
    id: spec.id,
    nodeType: spec.nodeType,
    hastTag: spec.hastTag,
    createState: spec.createState,
    claim: (node, parent, state) => spec.claim(node, parent, state as S),
    render: spec.render
  }
}
