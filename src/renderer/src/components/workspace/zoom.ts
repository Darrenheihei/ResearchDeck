/** Zoom ladder shared by the image and video viewers, so ⌘+ / ⌘− and the pill
 * step the same way in both. */
export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 8
/** ~20–40 % per step, so each press clearly moves, without jumping. */
export const ZOOM_STEPS = [
  0.1, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1, 1.2, 1.4, 1.7, 2, 2.5, 3, 4, 5, 6, 8
]
/** Trackpad pinch (small deltas): the zoom multiplies by exp(rate × delta). */
export const PINCH_ZOOM_RATE = 0.006
/** A mouse wheel notch under ⌘/Ctrl, by its delta size, moves one ladder step
 * instead — crisp, like the keyboard. */
export const WHEEL_NOTCH_DELTA = 50

export function zoomStepIn(current: number): number {
  return ZOOM_STEPS.find((step) => step > current * 1.001) ?? ZOOM_MAX
}

export function zoomStepOut(current: number): number {
  return [...ZOOM_STEPS].reverse().find((step) => step < current * 0.999) ?? ZOOM_MIN
}

export function clampZoom(zoom: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
}

/** Like `clampZoom`, with a higher floor — a viewer that fits its content
 * never shrinks below the fit. */
export function clampZoomAbove(floor: number, zoom: number): number {
  return Math.min(ZOOM_MAX, Math.max(floor, zoom))
}
