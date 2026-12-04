import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import { createReactBlockSpec, type DefaultReactSuggestionItem } from '@blocknote/react'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Film,
  Image as ImageIcon,
  Upload,
  X
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useVault } from '../../../state/VaultContext'
import type { BodyEditor } from './CalloutBlock'
import {
  dismissDropCursor,
  isMediaDrag,
  mediaAlign,
  mediaDrops,
  mediaKindFor,
  mediaRef,
  mediaWidth,
  parseMediaAlt,
  unsupportedDropMessage,
  unsupportedDropNames,
  type MediaAlign,
  type MediaDrop,
  vaultMediaUrl
} from './media'
import { useToast } from '../../../state/ToastContext'

/**
 * Image and video blocks, replacing BlockNote's defaults under the same type
 * names — so its own file handling keeps routing here: a file dropped in or
 * pasted becomes a block whose kind matches its MIME type (`fileBlockAccept`),
 * through the editor's `uploadFile`, which stores it in the vault.
 *
 * The block shows the media (`![caption|W](path)` in the file; media.ts) or,
 * while empty, a card to fill it: pick a file from the computer, or drop one
 * on it. Files are stored under the vault's attachments folder and referenced
 * by relative path. A caption can be edited under the media; the media is
 * resized by dragging the handles at its edges and aligned left, center or
 * right from the toolbar that shows on hover (the file keeps the width in the
 * `|W` suffix and the alignment in a `<div align>` wrapper).
 *
 * The card's buttons and inputs sit inside the editor DOM, where ProseMirror
 * maps any pointer event to the nearest text position; like the callout's
 * title, they are shielded by a capture-phase listener on `window` that stops
 * those events before the editor sees them — and, since stopped events never
 * reach React either, runs the buttons' actions itself through refs.
 *
 * NOTE: `createReactBlockSpec` returns a FACTORY — the schema receives the
 * invoked spec (`ImageBlockSpec()`), as for the callout.
 */

const mediaPropSchema = {
  url: { default: '' },
  caption: { default: '' },
  name: { default: '' },
  /** Width in pixels (`![caption|W]` in the file); 0 = natural size, up to the column. */
  width: { default: 0 },
  /** Horizontal placement of the media on its line. */
  align: { default: 'center', values: ['left', 'center', 'right'] }
} as const
const imageConfig = { type: 'image', propSchema: mediaPropSchema, content: 'none' } as const
const videoConfig = { type: 'video', propSchema: mediaPropSchema, content: 'none' } as const

type MediaKind = 'image' | 'video'
const MEDIA_ALIGNS: readonly MediaAlign[] = ['left', 'center', 'right']

interface MediaBlock {
  id: string
  props: { url: string; caption: string; name: string; width: number; align: MediaAlign }
}

/** The slice of the editor the view uses (the spec's editor satisfies it). */
interface MediaEditor {
  updateBlock(
    block: { id: string },
    update: {
      props: { url?: string; caption?: string; name?: string; width?: number; align?: MediaAlign }
    }
  ): unknown
  removeBlocks(blocks: string[]): unknown
  focus(): void
  /** An editor extension by key (the side menu's block drag lives there). */
  getExtension?: (key: string) => unknown
  /** The editor's file store (`uploadFile` option): a file in, its URL out. */
  uploadFile?: (
    file: File,
    blockId?: string
  ) => Promise<string | Record<string, unknown> | undefined>
}

/** The side menu extension's block drag, as its ⋮⋮ handle uses it. */
interface SideMenuDrag {
  blockDragStart: (
    event: { dataTransfer: DataTransfer | null; clientY: number },
    block: unknown
  ) => void
  blockDragEnd: () => void
}

/** The narrowest a media can be dragged to, in pixels. */
const MIN_MEDIA_WIDTH = 64

/** Why a file cannot go into a media block of the other kind. */
function wrongKindMessage(name: string, kind: 'image' | 'video'): string {
  return `Can’t embed "${name}" here — this block holds ${kind === 'image' ? 'images' : 'videos'}.`
}

function MediaView({
  block,
  editor,
  kind
}: {
  block: MediaBlock
  editor: MediaEditor
  kind: MediaKind
}): React.JSX.Element {
  const { active } = useVault()
  const toast = useToast()
  const { url, caption } = block.props
  const width = mediaWidth(block)
  const align = mediaAlign(block)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const captionRef = useRef<HTMLTextAreaElement | null>(null)
  /** The latest actions, for the capture-phase handlers below. */
  const actionsRef = useRef<{
    upload: () => void
    remove: () => void
    embed: (drop: MediaDrop) => void
    setAlign: (align: MediaAlign) => void
    resizeStart: (e: PointerEvent, handle: HTMLElement) => void
  }>({
    upload: () => {},
    remove: () => {},
    embed: () => {},
    setAlign: () => {},
    resizeStart: () => {}
  })

  useEffect(() => {
    actionsRef.current = {
      upload: () => fileInputRef.current?.click(),
      remove: () => {
        editor.removeBlocks([block.id])
        editor.focus()
      },
      setAlign: (next: MediaAlign) => {
        editor.updateBlock({ id: block.id }, { props: { align: next } })
      },
      // Resizing by a handle. The pointer's distance to the anchored edge(s)
      // sets the width — the alignment's side for a left/right-aligned media,
      // twice the distance to the center for a centered one — so the media
      // stays where it is aligned while it shrinks and grows. The width is
      // applied to the DOM as the pointer moves, and committed on release.
      resizeStart: (e: PointerEvent, handle: HTMLElement) => {
        const frame = handle.closest<HTMLElement>('.rd-media-frame')
        const body = frame?.parentElement ?? null
        const figure = body?.parentElement ?? null
        if (frame === null || body === null || figure === null) return
        const media = frame.querySelector<HTMLElement>('img, video')
        const column = figure.getBoundingClientRect()
        const side = figure.dataset.align ?? 'center'
        e.preventDefault()
        const apply = (px: number): number => {
          const next = Math.round(Math.min(Math.max(px, MIN_MEDIA_WIDTH), column.width))
          body.style.width = `${next}px`
          if (media !== null) media.style.width = '100%'
          return next
        }
        let next = apply(frame.getBoundingClientRect().width)
        const { cursor, userSelect } = document.body.style
        document.body.style.cursor = 'ew-resize'
        document.body.style.userSelect = 'none'
        const onMove = (ev: PointerEvent): void => {
          const x = ev.clientX
          next = apply(
            side === 'left'
              ? x - column.left
              : side === 'right'
                ? column.right - x
                : 2 * Math.abs(x - (column.left + column.right) / 2)
          )
        }
        const onUp = (): void => {
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onUp, true)
          document.body.style.cursor = cursor
          document.body.style.userSelect = userSelect
          if (next !== mediaWidth(block))
            editor.updateBlock({ id: block.id }, { props: { width: next } })
        }
        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', onUp, true)
      },
      embed: (drop: MediaDrop) => {
        const name =
          drop.source === 'vault'
            ? drop.relPath.slice(drop.relPath.lastIndexOf('/') + 1)
            : drop.file.name
        if (active === null) return
        // Only media of the block's kind.
        if (drop.kind !== kind) {
          toast.push('error', wrongKindMessage(name, kind))
          return
        }
        void (async () => {
          try {
            // A vault file is referenced where it is; an OS file is stored
            // first (through the editor's `uploadFile`, which also refreshes
            // the file tree) and then referenced.
            const url =
              drop.source === 'vault'
                ? vaultMediaUrl(active.vault.id, drop.relPath)
                : await editor.uploadFile?.(drop.file, block.id)
            if (typeof url !== 'string' || url === '') return // declined: the card stays
            editor.updateBlock({ id: block.id }, { props: { url, name } })
          } catch (err) {
            console.error('[media] Failed to embed the dropped file:', err)
            toast.push(
              'error',
              `Could not embed "${name}": ${err instanceof Error ? err.message : String(err)}`
            )
          }
        })()
      }
    }
  })

  // The capture-phase shield: pointer events on the card's controls never
  // reach the editor; the buttons' actions run from here (see the module doc).
  useEffect(() => {
    const stop = (e: Event): void => {
      const root = rootRef.current
      const target = e.target
      if (root === null || !(target instanceof Node) || !root.contains(target)) return
      if (!(target instanceof Element) || target.closest('[data-rd-media-ui]') === null) return
      e.stopPropagation()
      // A resize handle starts a drag from here (the pointer never reaches the editor).
      if (e.type === 'pointerdown') {
        const handle = target.closest<HTMLElement>('[data-resize]')
        if (handle !== null) actionsRef.current.resizeStart(e as PointerEvent, handle)
        return
      }
      if (e.type !== 'click') return
      const button = target.closest('button[data-action]')
      if (button === null) return
      const action = button.getAttribute('data-action')
      if (action === 'upload') actionsRef.current.upload()
      else if (action === 'remove') actionsRef.current.remove()
      else if (action !== null && action.startsWith('align-')) {
        actionsRef.current.setAlign(action.slice('align-'.length) as MediaAlign)
      }
    }
    const types = ['mousedown', 'pointerdown', 'click', 'dblclick'] as const
    for (const type of types) window.addEventListener(type, stop, true)
    return () => {
      for (const type of types) window.removeEventListener(type, stop, true)
    }
  }, [])

  // Dragging the media moves its block, as the side menu's handle does. The
  // drag starts through BlockNote's own block drag (the side menu extension's
  // `blockDragStart`): it selects the block and sets the drag's data and image,
  // and hides the handle while dragging. Started here, in the capture phase,
  // ahead of ProseMirror's dragstart — which then serializes that selection, so
  // the drop moves the whole block and drops into list items like any block.
  // ProseMirror clears the data BlockNote set; it is put back after, so a drop
  // outside the editor does not read as a foreign drag (BlockNote would delete
  // the block). The elements themselves are not draggable — their native drag
  // would carry the image as HTML, and the drop would insert a copy.
  useEffect(() => {
    const sideMenu = editor.getExtension?.('sideMenu') as SideMenuDrag | undefined
    const frameOf = (e: Event): HTMLElement | null => {
      const root = rootRef.current
      const target = e.target
      if (root === null || !(target instanceof Element)) return null
      const frame = target.closest<HTMLElement>('.rd-media-frame')
      return frame !== null && root.contains(frame) ? frame : null
    }
    let dragged: DataTransfer | null = null
    const onDragStart = (e: DragEvent): void => {
      const frame = frameOf(e)
      if (frame === null) return
      const target = e.target
      // The resize handles and the toolbar keep their own pointer handling.
      if (target instanceof Element && target.closest('[data-rd-media-ui]') !== null) {
        e.preventDefault()
        return
      }
      if (sideMenu === undefined || e.dataTransfer === null) return
      dragged = e.dataTransfer
      sideMenu.blockDragStart(e, block)
    }
    // Bubble phase: after ProseMirror's dragstart has cleared the data.
    const onDragStartDone = (e: DragEvent): void => {
      if (dragged !== null && dragged === e.dataTransfer) {
        dragged.setData('blocknote/html', dragged.getData('text/html'))
      }
    }
    const onDragEnd = (): void => {
      dragged = null
      sideMenu?.blockDragEnd()
    }
    window.addEventListener('dragstart', onDragStart, true)
    window.addEventListener('dragstart', onDragStartDone)
    window.addEventListener('dragend', onDragEnd, true)
    return () => {
      window.removeEventListener('dragstart', onDragStart, true)
      window.removeEventListener('dragstart', onDragStartDone)
      window.removeEventListener('dragend', onDragEnd, true)
    }
  }, [editor, block])

  // A file dropped on an empty card fills it. Handled in the capture phase on
  // `window`, ahead of the editor's drag handlers: they would otherwise show
  // their "insert above/below" cursor over the card and, on the drop, add a
  // neighbouring block instead of filling this one. The card is found from the
  // event target each time, so this keeps working across re-renders.
  useEffect(() => {
    /** The empty card under the event, when the event is inside this block. */
    const card = (e: Event): HTMLElement | null => {
      const root = rootRef.current
      const target = e.target
      if (root === null || !(target instanceof Node) || !root.contains(target)) return null
      return target instanceof Element ? target.closest<HTMLElement>('.rd-media-card') : null
    }
    /** The card currently highlighted, cleared when the drag moves off it. */
    let highlighted: HTMLElement | null = null
    const unhighlight = (): void => {
      highlighted?.removeAttribute('data-dragging')
      highlighted = null
    }
    // Chromium reports no `relatedTarget` on dragleave during a drag, so a
    // dragleave fires even when the pointer only moves to another child of the
    // card; the highlight is kept and cleared from the next dragover or drop
    // elsewhere, or when the drag ends.
    const onDragOver = (e: DragEvent): void => {
      const dt = e.dataTransfer
      const el = card(e)
      if (el === null || !isMediaDrag(dt)) {
        unhighlight()
        return
      }
      e.preventDefault()
      e.stopPropagation()
      dt.dropEffect = 'copy'
      highlighted = el
      el.setAttribute('data-dragging', 'true')
    }
    const onDrop = (e: DragEvent): void => {
      const el = card(e)
      if (el === null) {
        unhighlight()
        return
      }
      const unsupported = e.dataTransfer === null ? [] : unsupportedDropNames(e.dataTransfer)
      const drops = e.dataTransfer === null ? [] : mediaDrops(e.dataTransfer)
      if (unsupported.length === 0 && drops.length === 0) return
      // Nothing else may touch it: the editor's own drop handler would add a
      // neighbouring block (its generic file block takes any file).
      e.preventDefault()
      e.stopPropagation()
      unhighlight()
      dismissDropCursor(el)
      if (unsupported.length > 0) toast.push('error', unsupportedDropMessage(unsupported))
      for (const drop of drops) actionsRef.current.embed(drop)
    }
    const onDragEnd = (): void => unhighlight()
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('drop', onDrop, true)
    window.addEventListener('dragend', onDragEnd, true)
    return () => {
      unhighlight()
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('drop', onDrop, true)
      window.removeEventListener('dragend', onDragEnd, true)
    }
  }, [toast])

  // The caption textarea starts as tall as its text, and follows resizes,
  // since how much it wraps depends on the block's width.
  useEffect(() => {
    const el = captionRef.current
    if (el === null) return
    autosizeCaption(el)
    const observer = new ResizeObserver(() => autosizeCaption(el))
    if (el.parentElement !== null) observer.observe(el.parentElement)
    return () => observer.disconnect()
  }, [caption, url])

  if (url === '') {
    const Icon = kind === 'image' ? ImageIcon : Film
    return (
      <div ref={rootRef} className="rd-media-card">
        <Icon className="rd-media-card-icon" />
        <div className="rd-media-card-title">Add an {kind}</div>
        <div className="rd-media-card-hint">Drop a file here, or pick one from your computer</div>
        <div className="rd-media-card-actions" data-rd-media-ui>
          <button type="button" className="rd-media-btn" data-action="upload">
            <Upload size={14} />
            Upload
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          hidden
          accept={kind === 'image' ? 'image/*' : 'video/*'}
          onChange={(e) => {
            const file = e.target.files?.[0]
            const picked = file === undefined ? null : mediaKindFor(file)
            if (file !== undefined && picked !== null) {
              actionsRef.current.embed({ source: 'file', file, kind: picked })
            } else if (file !== undefined) {
              // The dialog filters by the block's kind, but that can be overridden.
              toast.push('error', wrongKindMessage(file.name, kind))
            }
            e.target.value = ''
          }}
        />
      </div>
    )
  }

  return (
    // `data-align` drives the placement (main.css); the body is as wide as the
    // media — its set width, or the media's own — so the caption under it wraps
    // at the same width.
    <figure ref={rootRef} className="rd-media" data-align={align}>
      <div className="rd-media-body" style={width > 0 ? { width: `${width}px` } : undefined}>
        {/* Draggable: the drag starts the block drag (the effect above); the
            media elements themselves are not draggable. */}
        <div className="rd-media-frame" draggable>
          {kind === 'image' ? (
            <img
              src={url}
              alt={caption}
              loading="lazy"
              draggable={false}
              style={width > 0 ? { width: '100%' } : undefined}
            />
          ) : (
            <video
              src={url}
              controls
              preload="metadata"
              draggable={false}
              style={width > 0 ? { width: '100%' } : undefined}
            />
          )}
          <div
            className="rd-media-handle"
            data-rd-media-ui
            data-resize="left"
            title="Resize"
            aria-hidden="true"
          />
          <div
            className="rd-media-handle"
            data-rd-media-ui
            data-resize="right"
            title="Resize"
            aria-hidden="true"
          />
          {/* Shown on hover: the alignment (as for equations) and Remove. */}
          <div
            className="rd-media-toolbar"
            data-rd-media-ui
            role="toolbar"
            aria-label={`${kind} options`}
          >
            {MEDIA_ALIGNS.map((option) => {
              const Icon =
                option === 'left' ? AlignLeft : option === 'center' ? AlignCenter : AlignRight
              return (
                <button
                  key={option}
                  type="button"
                  className={align === option ? 'rd-media-tool active' : 'rd-media-tool'}
                  data-action={`align-${option}`}
                  title={`Align ${option}`}
                  aria-label={`Align ${option}`}
                  aria-pressed={align === option}
                >
                  <Icon size={14} />
                </button>
              )
            })}
            <button
              type="button"
              className="rd-media-tool"
              data-action="remove"
              title={`Remove ${kind}`}
              aria-label={`Remove ${kind}`}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        {/* A textarea that grows with its text, so a long caption wraps onto
            further lines instead of running off the block; Enter commits. */}
        <textarea
          ref={captionRef}
          className="rd-media-caption"
          data-rd-media-ui
          rows={1}
          placeholder="Add a caption…"
          defaultValue={caption}
          aria-label="Caption"
          onInput={(e) => autosizeCaption(e.currentTarget)}
          onBlur={(e) => {
            if (e.currentTarget.value !== caption) {
              editor.updateBlock({ id: block.id }, { props: { caption: e.currentTarget.value } })
            }
          }}
          onKeyDown={(e) => {
            // Keep the editor's shortcuts out; Enter finishes the caption (a
            // caption is one line in the file).
            e.stopPropagation()
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            }
          }}
        />
      </div>
    </figure>
  )
}

/** As tall as the caption's wrapped text, within limits. */
function autosizeCaption(el: HTMLTextAreaElement): void {
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`
}

/** The `width` attribute of a pasted `<img>`/`<video>`, in pixels; 0 when none. */
function htmlWidth(el: HTMLElement): number {
  const width = Number(el.getAttribute('width'))
  return Number.isFinite(width) && width > 0 ? Math.round(width) : 0
}

/** Markdown and pasted HTML carry an image as `<img>` and a video as `<video>`;
 * either fills a block's url, caption and width (an image's alt text may hold
 * Obsidian's `|W` size suffix). */
function parseMedia(
  kind: MediaKind
): (el: HTMLElement) => Partial<MediaBlock['props']> | undefined {
  return (el) => {
    if (kind === 'image') {
      if (el.tagName !== 'IMG') return undefined
      const { caption, width } = parseMediaAlt(el.getAttribute('alt') ?? '')
      return {
        url: el.getAttribute('src') ?? '',
        caption,
        width: width > 0 ? width : htmlWidth(el)
      }
    }
    if (el.tagName !== 'VIDEO') return undefined
    const source = el.querySelector('source')
    const { caption } = parseMediaAlt(el.getAttribute('title') ?? '')
    return {
      url: el.getAttribute('src') ?? source?.getAttribute('src') ?? '',
      caption,
      width: htmlWidth(el)
    }
  }
}

export const ImageBlockSpec = createReactBlockSpec(imageConfig, {
  render: (props) => (
    <MediaView
      block={props.block as MediaBlock}
      editor={props.editor as MediaEditor}
      kind="image"
    />
  ),
  // What leaves the app (copy as HTML, export): the file's own reference.
  toExternalHTML: ({ block }) => {
    const props = (block as MediaBlock).props
    return (
      <img src={mediaRef(props.url)} alt={props.caption} width={mediaWidth(block) || undefined} />
    )
  },
  parse: parseMedia('image'),
  meta: { fileBlockAccept: ['image/*'] }
})

export const VideoBlockSpec = createReactBlockSpec(videoConfig, {
  render: (props) => (
    <MediaView
      block={props.block as MediaBlock}
      editor={props.editor as MediaEditor}
      kind="video"
    />
  ),
  toExternalHTML: ({ block }) => {
    const props = (block as MediaBlock).props
    return (
      <video
        src={mediaRef(props.url)}
        title={props.caption}
        width={mediaWidth(block) || undefined}
        controls
      />
    )
  },
  parse: parseMedia('video'),
  meta: { fileBlockAccept: ['video/*'] }
})

/**
 * The `/` items for the image and video blocks. BlockNote's own items do the
 * same insertion but then pop up their upload/embed panel; the block's card
 * already offers both, so these insert the block and stop there. Titles,
 * aliases and groups come from the editor's dictionary, as for the defaults.
 */
export function mediaSlashMenuItems(editor: BodyEditor): DefaultReactSuggestionItem[] {
  const menu = editor.dictionary.slash_menu
  const item = (kind: MediaKind): DefaultReactSuggestionItem => {
    const entry = menu[kind]
    const Icon = kind === 'image' ? ImageIcon : Film
    return {
      title: entry.title,
      aliases: entry.aliases,
      group: entry.group,
      subtext: entry.subtext,
      icon: <Icon size={18} />,
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(
          editor,
          kind === 'image' ? { type: 'image' } : { type: 'video' }
        )
      }
    }
  }
  return [item('image'), item('video')]
}
