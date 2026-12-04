import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { recallScroll, rememberScroll } from '../../lib/scrollMemory'

/** A restore ends — the content is revealed where it is — once nothing has
 * reflowed for this long: the content is laid out, later growth is left to the
 * browser's own scroll anchoring. */
const SETTLE_QUIET_MS = 80
/** However long the content keeps reflowing, a restore never holds the content
 * hidden longer than this. */
const RESTORE_CAP_MS = 1500
/** The user taking over ends a restore. */
const USER_INPUT = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const

interface ScrollMemory {
  /** Ref for the scroll container — a callback, because the container may
   * mount after the component (a "Loading…" state first) or remount. */
  scrollerRef: (el: HTMLDivElement | null) => void
  /** The container's `onScroll`. */
  onScroll: () => void
  /** The tag a restore was made with on the current mount — null when the
   * position was not restored (nothing remembered, or the tag changed). */
  restoredTagRef: RefObject<string | null>
}

/**
 * Remembers where each tab's reader was, so switching back returns there,
 * while a file opened anew starts from the top (entries live only as long as
 * their tab — see `forgetScroll`). The position is kept as a fraction of the
 * scroll height and re-applied while the content settles, so it lands exactly
 * once everything is laid out, at any zoom. While it settles, the container is
 * kept transparent: the content appears at the target position instead of
 * visibly scrolling into it.
 *
 * `tag` names what the tab shows (a PDF's citation target): a remembered
 * position is restored only while the tag still matches, so a new citation
 * jumps as before.
 */
export function useScrollMemory(tabId: string | undefined, tag = ''): ScrollMemory {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  // Bumped whenever a new container attaches, so the restore effect re-runs
  // for it — the container may mount after a "Loading…" state, or remount
  // (another file in the same viewer). Re-attaching the same element (an
  // unstable ref callback) changes nothing.
  const [attachGeneration, setAttachGeneration] = useState(0)
  const attachedRef = useRef<HTMLDivElement | null>(null)
  const tagRef = useRef(tag)
  useEffect(() => {
    tagRef.current = tag
  }, [tag])
  const restoringRef = useRef(false)
  const restoredTagRef = useRef<string | null>(null)

  const attach = useCallback((el: HTMLDivElement | null): void => {
    scrollerRef.current = el
    if (el !== null && el !== attachedRef.current) {
      attachedRef.current = el
      setAttachGeneration((generation) => generation + 1)
    }
  }, [])

  const onScroll = useCallback((): void => {
    const el = scrollerRef.current
    if (restoringRef.current || el === null || tabId === undefined) return
    if (el.scrollHeight <= 0) return
    rememberScroll(tabId, el.scrollTop / el.scrollHeight, tagRef.current)
  }, [tabId])

  useLayoutEffect(() => {
    restoredTagRef.current = null
    const el = scrollerRef.current
    if (el === null || tabId === undefined) return
    const saved = recallScroll(tabId)
    if (saved === undefined || saved.tag !== tagRef.current) return
    const target = (): number => saved.ratio * el.scrollHeight
    restoredTagRef.current = saved.tag
    restoringRef.current = true
    // Transparent until the position is set on the settled layout: the content
    // shows up where it belongs, never seen scrolling into place.
    const previousOpacity = el.style.opacity
    el.style.opacity = '0'
    let pending = true
    let quiet = 0
    let cap = 0

    const apply = (): void => {
      if (pending && el.scrollHeight > 0) el.scrollTop = target()
    }
    // Someone else scrolled the container meanwhile (an editor focusing itself
    // on mount): the restore keeps its position until it settles.
    const onScrollDuringRestore = (): void => {
      if (pending && Math.abs(el.scrollTop - target()) > 1) apply()
    }
    const stop = (): void => {
      if (!pending) return
      pending = false
      restoringRef.current = false
      el.style.opacity = previousOpacity
      window.clearTimeout(quiet)
      window.clearTimeout(cap)
      resize.disconnect()
      mutation.disconnect()
      el.removeEventListener('scroll', onScrollDuringRestore)
      for (const type of USER_INPUT) el.removeEventListener(type, stop, true)
    }
    // The content grew or shrank (pages rendering, blocks mounting, images
    // loading): re-apply, and keep the restore alive.
    const keep = (): void => {
      if (!pending) return
      apply()
      window.clearTimeout(quiet)
      quiet = window.setTimeout(stop, SETTLE_QUIET_MS)
    }
    let observed: Element | null = null
    const resize = new ResizeObserver(keep)
    const observeContent = (): void => {
      const next = el.firstElementChild
      if (next === observed) return
      if (observed !== null) resize.unobserve(observed)
      observed = next
      if (observed !== null) resize.observe(observed)
    }
    const mutation = new MutationObserver(() => {
      observeContent()
      keep()
    })

    observeContent()
    mutation.observe(el, { childList: true })
    el.addEventListener('scroll', onScrollDuringRestore, { passive: true })
    for (const type of USER_INPUT) el.addEventListener(type, stop, true)
    apply()
    quiet = window.setTimeout(stop, SETTLE_QUIET_MS)
    cap = window.setTimeout(stop, RESTORE_CAP_MS)
    return stop
  }, [attachGeneration, tabId])

  return { scrollerRef: attach, onScroll, restoredTagRef }
}
