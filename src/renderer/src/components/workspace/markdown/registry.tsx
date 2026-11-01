import { createElement } from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { Components } from 'react-markdown'
import { DATA_TYPES } from './dataTypes'
import type { AnyMarkdownDataType, MdastNode } from './types'

/** mdast type → default hast tag, when the two differ. */
const DEFAULT_HAST_TAG: Record<string, string> = { paragraph: 'p' }

/** Detectors grouped by the mdast node type they inspect. */
const byNodeType = new Map<string, AnyMarkdownDataType[]>()
/** Normalized mount tag (hastTag ?? default ?? nodeType) per data type. */
const mountTagOf = new Map<AnyMarkdownDataType, string>()
/** Renderers grouped by the hast tag their dispatcher is mounted on. */
const byRenderTag = new Map<string, Map<string, AnyMarkdownDataType>>()

for (const dataType of DATA_TYPES) {
  const nodeTypeList = byNodeType.get(dataType.nodeType) ?? []
  nodeTypeList.push(dataType)
  byNodeType.set(dataType.nodeType, nodeTypeList)

  const mountTag = dataType.hastTag ?? DEFAULT_HAST_TAG[dataType.nodeType] ?? dataType.nodeType
  mountTagOf.set(dataType, mountTag)
  const idMap = byRenderTag.get(mountTag) ?? new Map<string, AnyMarkdownDataType>()
  idMap.set(dataType.id, dataType)
  byRenderTag.set(mountTag, idMap)
}

/**
 * remark plugin: runs every registered data-type detector over the AST.
 * The first detector to claim a node wins; the node gets a `data-md-dt` id
 * plus its JSON payload in `data-md-dt-payload`, and its tag pinned to the
 * module's mount tag. Unclaimed nodes render normally.
 */
export const remarkDataTypes = (): ((tree: MdastNode) => void) => {
  // Fresh state per file render (e.g. question-numbering counters).
  const states = new Map<AnyMarkdownDataType, unknown>(
    DATA_TYPES.map((dataType) => [dataType, dataType.createState?.()])
  )
  return (tree) => {
    const walk = (node: MdastNode, parent: MdastNode | null): void => {
      for (const dataType of byNodeType.get(node.type) ?? []) {
        const payload = dataType.claim(node, parent, states.get(dataType))
        if (payload !== null) {
          // Always pin the tag to the mount tag so the node is guaranteed to
          // hit its dispatcher, whatever the default tag of the node type is.
          node.data = {
            hName: mountTagOf.get(dataType),
            hProperties: {
              'data-md-dt': dataType.id,
              'data-md-dt-payload': JSON.stringify(payload)
            }
          }
          break
        }
      }
      // Iterate a copy: claims may splice siblings (e.g. Q&A consuming its
      // `[!ans]` blockquote) out of node.children.
      for (const child of [...(node.children ?? [])]) walk(child, node)
    }
    walk(tree, null)
  }
}

interface DispatchProps {
  node?: unknown
  children?: ReactNode
}

/** Build the dispatcher for one rendered tag. */
function createDispatch(
  tag: string,
  byId: Map<string, AnyMarkdownDataType>
): ComponentType<DispatchProps> {
  return function Dispatch({ node, children }: DispatchProps) {
    // react-markdown hands us the hast element; the plugin's hProperties were
    // merged into its `properties` (data-* keys stay kebab-cased there).
    const properties =
      (node as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
    const id = properties['data-md-dt']
    const payloadRaw = properties['data-md-dt-payload']
    const dataType = typeof id === 'string' ? byId.get(id) : undefined

    // Unclaimed node: default rendering.
    if (dataType === undefined || typeof payloadRaw !== 'string') {
      return createElement(tag, null, children)
    }

    let payload: unknown
    try {
      payload = JSON.parse(payloadRaw) as unknown
    } catch {
      payload = {}
    }
    return dataType.render(payload as never, children)
  }
}

/** react-markdown `components` map routing claimed nodes to their data type. */
export const markdownComponents = Object.fromEntries(
  [...byRenderTag].map(([tag, byId]) => [tag, createDispatch(tag, byId)])
) as Components
