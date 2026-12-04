import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType } from 'react'
import type { Toast, ToastKind } from '../../state/ToastContext'
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon, XIcon } from '../icons'

/** How long a toast stays on its own; `null` keeps it until it is closed. */
const AUTO_DISMISS_MS: Record<ToastKind, number | null> = {
  info: 5000,
  success: 5000,
  warning: null,
  error: null
}

const KIND: Record<
  ToastKind,
  { icon: ComponentType<{ className?: string }>; iconClass: string; borderClass: string }
> = {
  info: { icon: InfoIcon, iconClass: 'text-accent', borderClass: 'border-accent' },
  success: { icon: CircleCheckIcon, iconClass: 'text-ok', borderClass: 'border-ok' },
  warning: {
    icon: TriangleAlertIcon,
    iconClass: 'text-amber-600 dark:text-amber-400',
    borderClass: 'border-amber-600 dark:border-amber-400'
  },
  error: { icon: CircleAlertIcon, iconClass: 'text-danger', borderClass: 'border-danger' }
}

interface ToastViewportProps {
  toasts: Toast[]
  onDismiss(id: number): void
}

/** The stack at the top right: newest first, so earlier toasts are pushed
 * down. `no-drag`: it overlaps the title bar's drag region, where clicks would
 * otherwise move the window instead of reaching the toasts. */
export function ToastViewport({ toasts, onDismiss }: ToastViewportProps): React.JSX.Element {
  // Windows' caption buttons sit in the top-right corner: start below them.
  const top = window.electron.process.platform === 'win32' ? 'top-12' : 'top-3'
  return (
    <div
      className={`no-drag pointer-events-none fixed right-3 ${top} z-[70] flex w-96 max-w-[calc(100vw-1.5rem)] flex-col gap-2`}
      aria-live="polite"
      aria-label="Notifications"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  )
}

interface ToastItemProps {
  toast: Toast
  onDismiss(id: number): void
}

function ToastItem({ toast, onDismiss }: ToastItemProps): React.JSX.Element {
  const { id, kind, text } = toast
  const { icon: Icon, iconClass, borderClass } = KIND[kind]
  const dismiss = useCallback((): void => onDismiss(id), [onDismiss, id])

  // Auto-dismiss, paused while hovered (the user is reading or selecting the
  // text): the remaining time resumes on leave rather than starting over.
  const timeout = AUTO_DISMISS_MS[kind]
  const [hovered, setHovered] = useState(false)
  const remainingRef = useRef(timeout ?? 0)
  const startedAtRef = useRef(0)
  useEffect(() => {
    if (timeout === null || hovered) return
    startedAtRef.current = Date.now()
    const timer = window.setTimeout(dismiss, remainingRef.current)
    return () => {
      window.clearTimeout(timer)
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current))
    }
  }, [timeout, hovered, dismiss])

  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      className={`toast-in group pointer-events-auto flex items-start gap-3 rounded-xl border ${borderClass} bg-surface p-3 pr-2 shadow-xl`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconClass}`} />
      <SelectableText text={text} />
      <button
        type="button"
        className="select-none shrink-0 cursor-pointer rounded-md p-1 text-ink-soft opacity-0 transition-opacity hover:bg-surface-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
        onClick={dismiss}
        aria-label="Dismiss notification"
        title="Dismiss"
      >
        <XIcon className="h-4 w-4" />
      </button>
    </div>
  )
}

/**
 * The message, highlightable: a left-button drag selects natively (the app's
 * chrome is otherwise unselectable), and a right-button drag selects too —
 * from the caret where the button went down to the one under the pointer.
 */
function SelectableText({ text }: { text: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    x: number
    y: number
    moved: boolean
    anchor: { node: Node; offset: number } | null
  } | null>(null)
  // A right-drag ends with a context-menu event; it is swallowed once so the
  // menu does not pop over the selection just made (a plain right-click still
  // opens it, e.g. to copy).
  const swallowMenuRef = useRef(false)

  useEffect(() => {
    const move = (e: MouseEvent): void => {
      const drag = dragRef.current
      if (!drag) return
      if (!drag.moved) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return
        const start = document.caretRangeFromPoint(drag.x, drag.y)
        if (!start || !ref.current?.contains(start.startContainer)) {
          dragRef.current = null
          return
        }
        drag.moved = true
        drag.anchor = { node: start.startContainer, offset: start.startOffset }
      }
      // Only ever extend within this text: the pointer may leave the toast.
      const here = document.caretRangeFromPoint(e.clientX, e.clientY)
      if (!here || !drag.anchor || !ref.current?.contains(here.startContainer)) return
      window
        .getSelection()
        ?.setBaseAndExtent(
          drag.anchor.node,
          drag.anchor.offset,
          here.startContainer,
          here.startOffset
        )
    }
    const up = (): void => {
      const drag = dragRef.current
      dragRef.current = null
      if (drag?.moved) swallowMenuRef.current = true
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
  }, [])

  return (
    <div
      ref={ref}
      className="selectable min-w-0 flex-1 text-sm leading-5 break-words text-ink"
      onMouseDown={(e) => {
        if (e.button === 2)
          dragRef.current = { x: e.clientX, y: e.clientY, moved: false, anchor: null }
      }}
      onContextMenu={(e) => {
        if (!swallowMenuRef.current) return
        swallowMenuRef.current = false
        e.preventDefault()
      }}
    >
      {text}
    </div>
  )
}
