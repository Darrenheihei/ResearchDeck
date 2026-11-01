import type { AnyMarkdownDataType } from '../types'
import { calloutDataType } from './callout'

/**
 * Registry of custom Markdown "data types" (custom syntax + custom rendering).
 *
 * To add one:
 *   1. create a module in this folder implementing
 *      `defineDataType({ id, nodeType, claim, render })`
 *   2. push it into `DATA_TYPES` below
 *
 * The plugin (`registry.tsx`) picks everything up automatically — no changes
 * needed in `MarkdownViewer`.
 */
export const DATA_TYPES: AnyMarkdownDataType[] = [calloutDataType]
