import { useCallback, useEffect, useRef, useState } from 'react'
import {
  MaximizeIcon,
  MinimizeIcon,
  MinusIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  VolumeIcon,
  VolumeOffIcon
} from '../icons'
import { PINCH_ZOOM_RATE, WHEEL_NOTCH_DELTA, clampZoomAbove, zoomStepIn, zoomStepOut } from './zoom'

/** How long the controls stay up while playing, after the last pointer move. */
const HIDE_DELAY_MS = 2500
/** What ← / → skip. */
const SKIP_S = 5
/** How long the zoom pill stays up after a zoom change. */
const PILL_MS = 2500
/** A pan drag starts once the pointer has moved this far; a shorter press is a click. */
const PAN_THRESHOLD_PX = 4

/** The zoom and pan of the video within the stage: `zoom` 1 = fit, and the
 * pan is the offset of the content's center from the stage's, in pixels. */
interface View {
  zoom: number
  x: number
  y: number
}
const FIT_VIEW: View = { zoom: 1, x: 0, y: 0 }

/** The view clamped to the stage: the video, fitted into it and scaled, may
 * move until its edge meets the stage's — and not at all when it fits. */
function clampViewTo(
  stage: { w: number; h: number },
  natural: { w: number; h: number } | null,
  v: View
): View {
  const fit =
    natural === null || natural.w === 0 || natural.h === 0 || stage.w === 0 || stage.h === 0
      ? 1
      : Math.min(stage.w / natural.w, stage.h / natural.h)
  const boxW = natural === null ? stage.w : natural.w * fit
  const boxH = natural === null ? stage.h : natural.h * fit
  const maxX = Math.max(0, (boxW * v.zoom - stage.w) / 2)
  const maxY = Math.max(0, (boxH * v.zoom - stage.h) / 2)
  return {
    zoom: v.zoom,
    x: Math.min(maxX, Math.max(-maxX, v.x)),
    y: Math.min(maxY, Math.max(-maxY, v.y))
  }
}

function formatTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`
}

/** The end of the buffered range the playhead is in, in seconds. */
function bufferedEndAt(video: HTMLVideoElement): number {
  const t = video.currentTime
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= t && t <= video.buffered.end(i)) return video.buffered.end(i)
  }
  return video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0
}

interface VideoPlayerProps {
  src: string
  title: string
  /** The file cannot be decoded (unsupported codec or container). */
  onError(): void
}

/**
 * A video with its own controls. Chromium's native controls only seek when
 * the timeline is released; this scrub bar seeks as the pointer moves — one
 * seek in flight at a time, the next issued as soon as the previous frame
 * lands — so the frames follow the pointer, and the exact time is seeked on
 * release. `preload="auto"` keeps the whole file in memory through the vault
 * protocol, so each seek costs only decoding (from the previous keyframe).
 * Zoom (⌘/Ctrl + wheel, pinch, the pill, ⌘+/−/0) scales the video on its stage
 * toward the pointer, and a drag pans it when zoomed in.
 */
export function VideoPlayer({ src, title, onError }: VideoPlayerProps): React.JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const hideTimer = useRef<number | null>(null)
  // The scrub in progress: the time under the pointer, chased by seeks.
  const scrubRef = useRef<{
    active: boolean
    target: number
    inFlight: boolean
    wasPlaying: boolean
  } | null>(null)

  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [fullscreen, setFullscreen] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [controlsShown, setControlsShown] = useState(true)
  // While scrubbing, the time under the pointer (the bar follows it at once).
  const [scrub, setScrub] = useState<number | null>(null)

  // Zoom and pan: the video sits on a stage of its own (so the controls on top
  // stay unscaled); the view is a transform about the stage's center.
  const stageRef = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [view, setView] = useState<View>(FIT_VIEW)
  const [panning, setPanning] = useState(false)
  const [pillShown, setPillShown] = useState(false)
  const pillTimer = useRef<number | null>(null)
  const panDragRef = useRef<{
    x: number
    y: number
    vx: number
    vy: number
    moved: boolean
  } | null>(null)
  // A pan drag ends in a click on the stage; that one is swallowed.
  const swallowClickRef = useRef(false)

  const clampView = useCallback((v: View): View => clampViewTo(stage, natural, v), [stage, natural])
  // The view as shown: clamped to what the stage allows.
  const shownView = clampView(view)

  // The stage's size, tracked as the pane or full screen resizes.
  useEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const measure = (): void => setStage({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const showPill = useCallback((): void => {
    setPillShown(true)
    if (pillTimer.current !== null) window.clearTimeout(pillTimer.current)
    pillTimer.current = window.setTimeout(() => setPillShown(false), PILL_MS)
  }, [])
  /** Zooms by `next` (of the current zoom), keeping `anchor` — a point of the
   * stage, from its center — fixed on the content. */
  const zoomBy = useCallback(
    (next: (current: number) => number, anchor?: { x: number; y: number }): void => {
      setView((prev) => {
        const cur = clampView(prev)
        const zoom = clampZoomAbove(1, next(cur.zoom))
        // About the stage's center, unless the pointer is the anchor.
        const x = cur.x * (zoom / cur.zoom)
        const y = cur.y * (zoom / cur.zoom)
        return clampView(
          anchor === undefined
            ? { zoom, x, y }
            : {
                zoom,
                x: anchor.x - ((anchor.x - cur.x) / cur.zoom) * zoom,
                y: anchor.y - ((anchor.y - cur.y) / cur.zoom) * zoom
              }
        )
      })
      showPill()
    },
    [clampView, showPill]
  )
  const resetZoom = useCallback((): void => {
    setView(FIT_VIEW)
    showPill()
  }, [showPill])

  // ⌘/Ctrl + wheel and trackpad pinch zoom toward the pointer. A mouse wheel
  // notch (a large delta) moves one ladder step, a pinch tracks its gesture
  // directly. React's onWheel is passive, hence the native listener.
  useEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const anchor = {
        x: e.clientX - (rect.left + rect.width / 2),
        y: e.clientY - (rect.top + rect.height / 2)
      }
      if (Math.abs(e.deltaY) >= WHEEL_NOTCH_DELTA) {
        zoomBy(e.deltaY < 0 ? zoomStepIn : zoomStepOut, anchor)
      } else {
        zoomBy((z) => z * Math.exp(-e.deltaY * PINCH_ZOOM_RATE), anchor)
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  // ⌘/Ctrl + / − / 0, as in the image and PDF viewers (0 = fit).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.key === '0') {
        e.preventDefault()
        resetZoom()
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        zoomBy(zoomStepIn)
      } else if (e.key === '-') {
        e.preventDefault()
        zoomBy(zoomStepOut)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomBy, resetZoom])

  // Drag to pan, when zoomed in; a press that doesn't move is a click (play).
  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || shownView.zoom <= 1) return
    panDragRef.current = {
      x: e.clientX,
      y: e.clientY,
      vx: shownView.x,
      vy: shownView.y,
      moved: false
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    setPanning(true)
  }
  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = panDragRef.current
    if (d === null) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (!d.moved && Math.hypot(dx, dy) < PAN_THRESHOLD_PX) return
    d.moved = true
    setView((prev) => clampView({ ...prev, x: d.vx + dx, y: d.vy + dy }))
  }
  const onStagePointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = panDragRef.current
    if (d === null) return
    panDragRef.current = null
    if (d.moved) swallowClickRef.current = true
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId)
    setPanning(false)
  }

  const showControls = useCallback((): void => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    hideTimer.current = null
    setControlsShown(true)
  }, [])
  /** Shown now, hidden again after a pause of the pointer — only while playing. */
  const showControlsTemporarily = useCallback((): void => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    setControlsShown(true)
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null
      setControlsShown(false)
    }, HIDE_DELAY_MS)
  }, [])
  useEffect(
    () => () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    },
    []
  )

  /** After a seek lands: chase the pointer if it moved on. */
  const chase = useCallback((): void => {
    const s = scrubRef.current
    const video = videoRef.current
    if (s === null || video === null) return
    s.inFlight = false
    if (s.active && Math.abs(video.currentTime - s.target) > 0.03) {
      s.inFlight = true
      video.currentTime = s.target
    }
  }, [])

  // The element's state, mirrored.
  useEffect(() => {
    const video = videoRef.current
    if (video === null) return
    const on = (type: string, fn: () => void): void => video.addEventListener(type, fn)
    const mirrorTime = (): void => {
      if (scrubRef.current === null) setCurrent(video.currentTime)
    }
    const onPlay = (): void => {
      setPlaying(true)
      setWaiting(false)
      showControlsTemporarily()
    }
    const onPause = (): void => {
      setPlaying(false)
      showControls()
    }
    const onVolume = (): void => {
      setMuted(video.muted)
      setVolume(video.volume)
    }
    const onFullscreen = (): void => setFullscreen(document.fullscreenElement === wrapRef.current)
    on('loadedmetadata', () => {
      setDuration(video.duration)
      setBuffered(bufferedEndAt(video))
      setWaiting(false)
      // The frame's size, for the zoom's fit and pan limits.
      setNatural({ w: video.videoWidth, h: video.videoHeight })
    })
    on('durationchange', () => setDuration(video.duration))
    on('timeupdate', mirrorTime)
    on('seeking', mirrorTime)
    on('seeked', () => {
      mirrorTime()
      chase()
    })
    on('progress', () => setBuffered(bufferedEndAt(video)))
    on('play', onPlay)
    on('pause', onPause)
    on('waiting', () => setWaiting(true))
    on('playing', () => setWaiting(false))
    on('canplay', () => setWaiting(false))
    on('volumechange', onVolume)
    on('ended', () => {
      setPlaying(false)
      showControls()
    })
    onVolume()
    document.addEventListener('fullscreenchange', onFullscreen)
    return () => {
      // Listeners on a removed element go with it; the document one is ours.
      document.removeEventListener('fullscreenchange', onFullscreen)
    }
  }, [chase, showControls, showControlsTemporarily])

  const togglePlay = useCallback((): void => {
    const video = videoRef.current
    if (video === null) return
    if (video.paused) void video.play()
    else video.pause()
  }, [])

  const toggleFullscreen = useCallback((): void => {
    if (document.fullscreenElement !== null) void document.exitFullscreen()
    else void wrapRef.current?.requestFullscreen()
  }, [])

  const toggleMute = useCallback((): void => {
    const video = videoRef.current
    if (video !== null) video.muted = !video.muted
  }, [])

  // The scrub bar.
  const timeAt = (clientX: number): number => {
    const rect = barRef.current?.getBoundingClientRect()
    if (rect === undefined || duration === 0) return 0
    return Math.min(duration, Math.max(0, ((clientX - rect.left) / rect.width) * duration))
  }
  const onBarPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const video = videoRef.current
    if (video === null || duration === 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const target = timeAt(e.clientX)
    scrubRef.current = { active: true, target, inFlight: false, wasPlaying: !video.paused }
    video.pause()
    setScrub(target)
    scrubRef.current.inFlight = true
    video.currentTime = target
  }
  const onBarPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const s = scrubRef.current
    const video = videoRef.current
    if (s === null || !s.active || video === null) return
    s.target = timeAt(e.clientX)
    setScrub(s.target)
    if (!s.inFlight) {
      s.inFlight = true
      video.currentTime = s.target
    }
  }
  const onBarPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const video = videoRef.current
    const s = scrubRef.current
    if (video === null || s === null) return
    const target = timeAt(e.clientX)
    scrubRef.current = null
    setScrub(null)
    video.currentTime = target
    setCurrent(target)
    // Scrubbed to the very end: it ends there, nothing to resume.
    if (s.wasPlaying && target < duration - 0.05) void video.play()
    // Gone already on pointercancel.
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId)
  }

  // Keyboard: space/K play, ←/→ skip, ↑/↓ volume, M mute, F fullscreen.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const video = videoRef.current
    if (video === null || e.target instanceof HTMLInputElement) return
    const seekBy = (delta: number): void => {
      video.currentTime = Math.min(duration, Math.max(0, video.currentTime + delta))
    }
    const volumeBy = (delta: number): void => {
      video.muted = false
      video.volume = Math.min(1, Math.max(0, video.volume + delta))
    }
    if (e.key === ' ' || e.key === 'k') {
      e.preventDefault()
      togglePlay()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      seekBy(-SKIP_S)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      seekBy(SKIP_S)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      volumeBy(0.1)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      volumeBy(-0.1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      video.currentTime = 0
    } else if (e.key === 'End') {
      e.preventDefault()
      video.currentTime = duration
    } else if (e.key === 'm') toggleMute()
    else if (e.key === 'f') toggleFullscreen()
  }

  const shown = scrub ?? current
  const pct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0
  const bufferedPct = duration > 0 ? Math.min(100, (buffered / duration) * 100) : 0
  const button =
    'cursor-pointer rounded-md p-1.5 text-white/90 transition-colors hover:bg-white/15 hover:text-white'

  return (
    // The controls hide while playing once the pointer rests, and return on
    // any movement or focus.
    <div
      ref={wrapRef}
      className="group/player relative h-full w-full select-none bg-black outline-none"
      tabIndex={0}
      onKeyDown={onKeyDown}
      // Keyboard shortcuts work after clicking into the player (the volume
      // slider keeps its own focus for its arrows).
      onPointerDown={(e) => {
        if (!(e.target instanceof HTMLInputElement)) wrapRef.current?.focus({ preventScroll: true })
      }}
      onMouseMove={() => {
        if (videoRef.current?.paused === false) showControlsTemporarily()
        else showControls()
      }}
      onFocus={showControls}
    >
      {/* The stage: zoomed and panned as a whole, under the controls. */}
      <div
        ref={stageRef}
        className="absolute inset-0 overflow-hidden"
        style={{ cursor: shownView.zoom > 1 ? (panning ? 'grabbing' : 'grab') : 'default' }}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
        onClick={() => {
          // A drag that panned ends here; only a plain press toggles playback.
          if (swallowClickRef.current) {
            swallowClickRef.current = false
            return
          }
          togglePlay()
        }}
        onDoubleClick={toggleFullscreen}
      >
        <video
          ref={videoRef}
          src={src}
          title={title}
          preload="auto"
          playsInline
          onError={onError}
          className="h-full w-full object-contain"
          style={
            shownView.zoom === 1
              ? undefined
              : {
                  transform: `translate(${shownView.x}px, ${shownView.y}px) scale(${shownView.zoom})`
                }
          }
        />
      </div>
      {/* The zoom pill, like the image viewer's: on hover with the controls, and
          briefly after a change. */}
      <div
        className={`absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full bg-neutral-800/85 px-1.5 py-1 text-xs font-medium tabular-nums text-white shadow-lg transition-opacity duration-300 ${
          pillShown || controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <button
          type="button"
          className="rounded-full p-1 hover:bg-white/15"
          title="Zoom out (⌘−)"
          aria-label="Zoom out"
          onClick={() => zoomBy(zoomStepOut)}
        >
          <MinusIcon className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className="rounded-full px-1.5 py-0.5 hover:bg-white/15"
          title="Fit to window (⌘0)"
          onClick={resetZoom}
        >
          {Math.round(shownView.zoom * 100)}%
        </button>
        <button
          type="button"
          className="rounded-full p-1 hover:bg-white/15"
          title="Zoom in (⌘+)"
          aria-label="Zoom in"
          onClick={() => zoomBy(zoomStepIn)}
        >
          <PlusIcon className="h-3.5 w-3.5" />
        </button>
      </div>
      {waiting && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/25 border-t-white" />
        </div>
      )}
      <div
        className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-3 pb-1.5 pt-10 transition-opacity duration-200 ${
          controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        {/* The scrub bar: seeks as the pointer moves. */}
        <div
          ref={barRef}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={Math.round(shown)}
          aria-valuetext={formatTime(shown)}
          className="group/bar relative h-4 cursor-pointer touch-none"
          onPointerDown={onBarPointerDown}
          onPointerMove={onBarPointerMove}
          onPointerUp={onBarPointerUp}
          onPointerCancel={onBarPointerUp}
        >
          <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/25 transition-[height] group-hover/bar:h-1.5">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white/40"
              style={{ width: `${bufferedPct}%` }}
            />
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-accent"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div
            className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow ${
              scrub !== null ? '' : 'opacity-0 group-hover/bar:opacity-100'
            }`}
            style={{ left: `${pct}%` }}
          />
        </div>
        <div className="mt-0.5 flex items-center gap-0.5 text-white">
          <button
            type="button"
            className={button}
            title={playing ? 'Pause (space)' : 'Play (space)'}
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={togglePlay}
          >
            {playing ? <PauseIcon className="h-5 w-5" /> : <PlayIcon className="h-5 w-5" />}
          </button>
          <div className="group/vol flex items-center">
            <button
              type="button"
              className={button}
              title={muted ? 'Unmute (m)' : 'Mute (m)'}
              aria-label={muted ? 'Unmute' : 'Mute'}
              onClick={toggleMute}
            >
              {muted || volume === 0 ? (
                <VolumeOffIcon className="h-5 w-5" />
              ) : (
                <VolumeIcon className="h-5 w-5" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              aria-label="Volume"
              title="Volume"
              onChange={(e) => {
                const video = videoRef.current
                if (video === null) return
                video.muted = false
                video.volume = Number(e.target.value)
              }}
              className="w-0 cursor-pointer accent-accent opacity-0 transition-all duration-150 group-hover/vol:w-20 group-hover/vol:opacity-100 focus:w-20 focus:opacity-100"
            />
          </div>
          <span className="ml-1 text-xs tabular-nums text-white/90">
            {formatTime(shown)} / {formatTime(duration)}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            className={button}
            title={fullscreen ? 'Exit full screen (f)' : 'Full screen (f)'}
            aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
            onClick={toggleFullscreen}
          >
            {fullscreen ? (
              <MinimizeIcon className="h-5 w-5" />
            ) : (
              <MaximizeIcon className="h-5 w-5" />
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
