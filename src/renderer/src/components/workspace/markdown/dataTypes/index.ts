import type { AnyMarkdownDataType } from '../types'
import { calloutDataType } from './callout'
import { qaDataType } from './qa'

/**
 * Registry of custom Markdown "data types" (custom syntax + custom rendering).
 *
 * To add one:
 *   1. create a module in this folder implementing
 *      `defineDataType({ id, nodeType, claim, render })`
 *   2. push it into `DATA_TYPES` below
 *
 * ORDER = PRIORITY: earlier entries claim first, so `qa` must come before
 * `callout` (whose generic `[!word]` marker would otherwise swallow `[!que]`).
 *
 * The plugin (`registry.tsx`) picks everything up automatically — no changes
 * needed in `MarkdownViewer`.
 */
export const DATA_TYPES: AnyMarkdownDataType[] = [qaDataType, calloutDataType]
