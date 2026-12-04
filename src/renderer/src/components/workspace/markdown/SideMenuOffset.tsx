import { SideMenuController } from '@blocknote/react'

/**
 * Block side menu (the six-dot drag handle shown on hover).
 *
 * BlockNote places the 30px menu at the hovered block's top and shifts it down
 * with an `offset` middleware whose cross-axis value is a HARD-CODED constant
 * per block type, tuned to its default heading sizes (H1 39px, H2 27px,
 * H3 18.5px, H4–H6 0). With another heading scale (we use Obsidian's) those
 * constants no longer center the handle on the heading's line. This middleware
 * replaces it: for headings the shift is measured from the block itself — its
 * top padding plus half the difference between the first line's height and the
 * menu's height — so the handle centers on the first line at any font size.
 * Every other block type keeps BlockNote's constants.
 */

/** Structural slice of Floating UI's `MiddlewareState` this middleware reads. */
interface OffsetState {
  /** The position computed so far (`left-start`: the menu's top at the block's top). */
  x: number
  y: number
  elements: {
    /** BlockNote places the menu with a virtual element whose `contextElement`
     * is the block's outer element (see GenericPopover). */
    reference: Element | { contextElement?: Element | null }
    floating: HTMLElement | null
  }
}

/** BlockNote's own cross-axis offsets for the non-heading block types. */
function blockNoteOffset(content: Element, type: string): number {
  const hasMedia = content.querySelector('img, video, audio, iframe, a[href]') !== null
  if (type === 'audio' || type === 'table') return 15
  if (type === 'file') return hasMedia ? 4 : 12
  if (type === 'image' || type === 'video') return hasMedia ? 0 : 12
  return 0
}

/** A heading's shift: the block's top padding plus half the difference
 * between its first line's height and the menu's height, so the handle
 * centers on that line at any heading scale. */
function headingOffset(content: Element, menuHeight: number): number {
  const style = window.getComputedStyle(content)
  const inline = content.querySelector('.bn-inline-content')
  const fontSize = parseFloat(style.fontSize) || 16
  const specified = parseFloat(window.getComputedStyle(inline ?? content).lineHeight)
  // A computed line height is in px; "normal" (NaN) falls back to the
  // font size × 1.5, and a unitless value (smaller than the font) is
  // treated as the multiplier it is.
  const line = Number.isNaN(specified)
    ? fontSize * 1.5
    : specified < fontSize
      ? specified * fontSize
      : specified
  return parseFloat(style.paddingTop) + Math.max(0, (line - menuHeight) / 2)
}

/**
 * The side menu's cross-axis offset, as a Floating UI middleware.
 *
 * A middleware hands back a POSITION, not a shift (`computePosition` does
 * `y = nextY ?? y`; Floating UI's `offset` returns `y + delta`), so the shift
 * is added to the incoming `y` here. Returning the shift alone would pin the
 * menu to the top of the page.
 */
export const sideMenuOffsetMiddleware = {
  name: 'sideMenuOffset',
  fn: ({ x, y, elements }: OffsetState): { x: number; y: number } => {
    const block =
      elements.reference instanceof Element ? elements.reference : elements.reference.contextElement
    const content =
      block === undefined || block === null
        ? null
        : block.matches('.bn-block-content')
          ? block
          : block.querySelector('.bn-block-content')
    if (content === null) return { x, y }
    const type = content.getAttribute('data-content-type') ?? ''
    const shift =
      type === 'heading'
        ? headingOffset(content, elements.floating?.offsetHeight ?? 30)
        : blockNoteOffset(content, type)
    return { x, y: y + shift }
  }
}

/** The block side menu with the heading-aware handle offset. Render inside a
 * `BlockNoteView` whose built-in `sideMenu` is disabled. */
export function BlockSideMenu(): React.JSX.Element {
  return (
    <SideMenuController
      floatingUIOptions={{ useFloatingOptions: { middleware: [sideMenuOffsetMiddleware] } }}
    />
  )
}
