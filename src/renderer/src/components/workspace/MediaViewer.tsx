import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useVault } from '../../state/VaultContext'
import { useToast } from '../../state/ToastContext'
import { baseName, btnGhost, fileExtLabel, isVideoFile } from '../../lib/ui'
import { vaultMediaUrl } from './markdown/media'
import { VideoPlayer } from './VideoPlayer'
import { PINCH_ZOOM_RATE, WHEEL_NOTCH_DELTA, clampZoom, zoomStepIn, zoomStepOut } from './zoom'
import { MinusIcon, PlusIcon } from '../icons'

interface MediaViewerProps {
  vaultId: string
  relPath: string
}

/** An image or video file opened in a tab, loaded through the vault protocol
 * (which serves the right content type and byte ranges, so a video can seek). */
export function MediaViewer({ vaultId, relPath }: MediaViewerProps): React.JSX.Element {
  const url = vaultMediaUrl(vaultId, relPath)
  return isVideoFile(relPath) ? (
    <VideoPane url={url} relPath={relPath} />
  ) : (
    <ImagePane url={url} relPath={relPath} />
  )
}

/** The browser cannot decode every format (HEIC, some TIFF and video codecs):
 * say so, and offer the file manager instead. */
function Unsupported({
  relPath,
  kind
}: {
  relPath: string
  kind: 'image' | 'video'
}): React.JSX.Element {
  const { active } = useVault()
  const toast = useToast()
  const ext = fileExtLabel(relPath)
  const reveal = async (): Promise<void> => {
    if (active === null) return
    const res = await window.api.vault.revealPath({ absPath: `${active.vault.path}/${relPath}` })
    if (!res.ok) toast.push('error', `Could not reveal the file: ${res.error.message}`)
  }
  return (
    <div className="flex h-full items-center justify-center bg-neutral-200 p-8 dark:bg-neutral-900">
      <div className="max-w-sm rounded-xl border border-line bg-surface p-6 text-center">
        <p className="truncate text-sm font-medium text-ink">{baseName(relPath)}</p>
        <p className="mt-2 text-xs leading-5 text-ink-soft">
          This {kind} can’t be previewed here — {ext === '' ? 'its format' : ext} isn’t supported by
          the viewer. Open it from the file manager instead.
        </p>
        <button type="button" className={`${btnGhost} mt-4`} onClick={() => void reveal()}>
          Reveal in file manager
        </button>
      </div>
    </div>
  )
}

function VideoPane({ url, relPath }: { url: string; relPath: string }): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  if (failed) return <Unsupported relPath={relPath} kind="video" />
  return (
    <VideoPlayer key={url} src={url} title={baseName(relPath)} onError={() => setFailed(true)} />
  )
}

/** Space kept around a fitted image. */
const FIT_PADDING = 48
/** How long the zoom pill stays up after a zoom change. */
const PILL_MS = 2500

function ImagePane({ url, relPath }: { url: string; relPath: string }): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  // null = fit the pane; a number = that multiple of the image's pixels.
  const [zoom, setZoom] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [pannable, setPannable] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [pillShown, setPillShown] = useState(false)
  const pillTimer = useRef<number | null>(null)
  // The viewport's center in content fractions, kept across a zoom change.
  const keepCenterRef = useRef<{ fx: number; fy: number } | null>(null)

  // The space available, tracked as the pane resizes.
  useEffect(() => {
    const el = boxRef.current
    if (el === null) return
    const measure = (): void => setBox({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const fit =
    natural === null || box.w === 0
      ? 1
      : Math.min((box.w - FIT_PADDING) / natural.w, (box.h - FIT_PADDING) / natural.h, 1)
  const scale = zoom ?? fit

  const showPill = useCallback((): void => {
    setPillShown(true)
    if (pillTimer.current !== null) window.clearTimeout(pillTimer.current)
    pillTimer.current = window.setTimeout(() => setPillShown(false), PILL_MS)
  }, [])
  useEffect(
    () => () => {
      if (pillTimer.current !== null) window.clearTimeout(pillTimer.current)
    },
    []
  )

  // A zoom change keeps the viewport center where it was, content-wise.
  useLayoutEffect(() => {
    const el = boxRef.current
    if (el === null) return
    const keep = keepCenterRef.current
    keepCenterRef.current = null
    if (keep !== null) {
      el.scrollLeft = keep.fx * el.scrollWidth - el.clientWidth / 2
      el.scrollTop = keep.fy * el.scrollHeight - el.clientHeight / 2
    }
    setPannable(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
  }, [scale, natural])

  const zoomTo = useCallback(
    (next: number): void => {
      const el = boxRef.current
      if (el === null) return
      keepCenterRef.current = {
        fx: (el.scrollLeft + el.clientWidth / 2) / Math.max(1, el.scrollWidth),
        fy: (el.scrollTop + el.clientHeight / 2) / Math.max(1, el.scrollHeight)
      }
      setZoom(clampZoom(next))
      showPill()
    },
    [showPill]
  )

  // ⌘/Ctrl + / − / 0, as in the PDF viewer (0 = fit).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.key === '0') {
        e.preventDefault()
        setZoom(null)
        showPill()
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        zoomTo(zoomStepIn(zoom ?? fit))
      } else if (e.key === '-') {
        e.preventDefault()
        zoomTo(zoomStepOut(zoom ?? fit))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoom, fit, zoomTo, showPill])

  // ⌘/Ctrl + wheel and trackpad pinch zoom; a plain wheel scrolls. A mouse
  // wheel notch (a large delta) moves one ladder step, a pinch tracks its
  // gesture directly. React's onWheel is passive, hence the native listener.
  useEffect(() => {
    const el = boxRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const current = zoom ?? fit
      if (Math.abs(e.deltaY) >= WHEEL_NOTCH_DELTA) {
        zoomTo(e.deltaY < 0 ? zoomStepIn(current) : zoomStepOut(current))
      } else {
        zoomTo(clampZoom(current * Math.exp(-e.deltaY * PINCH_ZOOM_RATE)))
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoom, fit, zoomTo])

  // Drag to pan, when the image overflows the pane.
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    // The pill's buttons keep their clicks (a captured pointer would hand
    // the click to the pane).
    if (e.button !== 0 || !pannable) return
    if (e.target instanceof Element && e.target.closest('button') !== null) return
    const el = e.currentTarget
    dragRef.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
    el.setPointerCapture(e.pointerId)
    setDragging(true)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (drag === null) return
    e.currentTarget.scrollLeft = drag.left - (e.clientX - drag.x)
    e.currentTarget.scrollTop = drag.top - (e.clientY - drag.y)
  }
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current === null) return
    dragRef.current = null
    e.currentTarget.releasePointerCapture(e.pointerId)
    setDragging(false)
  }

  if (failed) return <Unsupported relPath={relPath} kind="image" />

  return (
    <div
      ref={boxRef}
      className="group flex h-full overflow-auto bg-neutral-200 dark:bg-neutral-900"
      style={{ cursor: dragging ? 'grabbing' : pannable ? 'grab' : 'default' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {/* `m-auto` centers a fitted image and, when it overflows, keeps the
          scroll area starting at its top-left (unlike justify-center). */}
      <img
        src={url}
        alt={baseName(relPath)}
        draggable={false}
        onLoad={(e) =>
          setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
        }
        onError={() => setFailed(true)}
        onDoubleClick={() => {
          setZoom((z) => (z === null ? 1 : null))
          showPill()
        }}
        className={`m-auto select-none ${natural === null ? 'opacity-0' : ''}`}
        style={
          natural === null
            ? undefined
            : {
                width: `${natural.w * scale}px`,
                height: `${natural.h * scale}px`,
                maxWidth: 'none'
              }
        }
      />
      {/* The zoom pill, like the PDF viewer's page pill: on hover, and briefly
          after a change. */}
      <div
        className={`fixed bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full bg-neutral-800/85 px-1.5 py-1 text-xs font-medium tabular-nums text-white shadow-lg transition-opacity duration-300 ${
          pillShown ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
        }`}
      >
        <button
          type="button"
          className={`rounded-full p-1 hover:bg-white/15 ${pillShown ? '' : 'pointer-events-none group-hover:pointer-events-auto'}`}
          title="Zoom out (⌘−)"
          onClick={() => zoomTo(zoomStepOut(zoom ?? fit))}
        >
          <MinusIcon className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className={`rounded-full px-1.5 py-0.5 hover:bg-white/15 ${pillShown ? '' : 'pointer-events-none group-hover:pointer-events-auto'}`}
          title="Fit to window (⌘0)"
          onClick={() => {
            setZoom(null)
            showPill()
          }}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          className={`rounded-full p-1 hover:bg-white/15 ${pillShown ? '' : 'pointer-events-none group-hover:pointer-events-auto'}`}
          title="Zoom in (⌘+)"
          onClick={() => zoomTo(zoomStepIn(zoom ?? fit))}
        >
          <PlusIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}
