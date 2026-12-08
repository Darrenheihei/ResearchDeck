import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RESEARCH_PAPERS_DIR, type VaultNode, type VaultTree } from '@shared/types'
import { useVault } from '../../state/VaultContext'
import { fileExtLabel, isImageFile, isMarkdownFile, isPdfFile, isVideoFile } from '../../lib/ui'
import {
  BookTextIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  LibraryBigIcon,
  MarkdownIcon,
  PdfIcon,
  VideoIcon
} from '../icons'

/** What a drag from the tree carries: the vault-relative path of the file or
 * folder under the pointer (the editor reads it too, to reference or embed
 * the file). */
const VAULT_PATH_MIME = 'application/x-rd-vault-path'
/** A drag of several selected rows also lists them all, one per line. */
const VAULT_PATHS_MIME = 'application/x-rd-vault-paths'

/** Whether the row being dragged may be dropped into the folder `dir` ('' =
 * the vault root): not into itself or a descendant, and not into the folder
 * it is already in. */
function canDropInto(dragging: string, dir: string): boolean {
  if (dragging === dir || dir.startsWith(`${dragging}/`)) return false
  const slash = dragging.lastIndexOf('/')
  const parent = slash === -1 ? '' : dragging.slice(0, slash)
  return parent !== dir
}

interface FileTreeProps {
  tree: VaultTree
  activeRelPath: string | null
  onOpenFile(relPath: string): void
  onPinFile(relPath: string): void
}

interface NodeRowProps {
  node: VaultNode
  depth: number
  expanded: Set<string>
  researchPaths: Set<string>
  /** The selected rows' paths. */
  selectedPaths: Set<string>
  activeRelPath: string | null
  /** A click on the row: the tree makes it a selection (⌘/⇧ aware) and opens
   * or expands it. */
  onClick(e: React.MouseEvent, node: VaultNode): void
  onPinFile(relPath: string): void
  onHoverFile(node: VaultNode, rect: DOMRect): void
  onHoverLeave(): void
  suppressTooltip: boolean
  /** Whether a drop into this folder would move any of the dragged rows. */
  acceptsDrop(dir: string): boolean
  onDragStart(e: React.DragEvent, path: string): void
  onDragEnd(): void
  /** The dragged rows that may go into `dir` are moved there. */
  onDropFiles(dir: string): void
  /** Right-click on a file or folder: its native context menu at the pointer. */
  onFileContextMenu(e: React.MouseEvent, node: VaultNode): void
}

function NodeRow({
  node,
  depth,
  expanded,
  researchPaths,
  selectedPaths,
  activeRelPath,
  onClick,
  onPinFile,
  onHoverFile,
  onHoverLeave,
  suppressTooltip,
  acceptsDrop,
  onDragStart,
  onDragEnd,
  onDropFiles,
  onFileContextMenu
}: NodeRowProps): React.JSX.Element {
  const isDir = node.kind === 'directory'
  const isOpen = isDir && expanded.has(node.path)
  const selected = selectedPaths.has(node.path)
  const isActive = !isDir && node.path === activeRelPath
  const isPdf = !isDir && isPdfFile(node.path)
  const isMd = !isDir && isMarkdownFile(node.path)
  const isImage = !isDir && isImageFile(node.path)
  const isVideo = !isDir && isVideoFile(node.path)
  // Research-paper folders live only inside the Research Papers root.
  const isResearchFolder = isDir && researchPaths.has(node.path)
  const isResearchRoot = isDir && depth === 0 && node.name === RESEARCH_PAPERS_DIR
  const indent = { paddingLeft: `${8 + depth * 14}px` }
  // A folder row is a drop target while a row is dragged over it.
  const [dropOver, setDropOver] = useState(false)
  const onContextMenu = (e: React.MouseEvent): void => {
    // The native menu: Open, Open in default app, Show in Finder, Delete — and
    // "Paste as citation" for a markdown file. The default menu is suppressed.
    e.preventDefault()
    e.stopPropagation()
    onHoverLeave()
    onFileContextMenu(e, node)
  }

  if (isDir) {
    const hasChildren = !!node.children && node.children.length > 0
    const accepts = acceptsDrop(node.path)
    return (
      // The folder's whole section — its header and, when expanded, the rows
      // and space below — is the drop target: a drag over anything inside
      // that no nearer row claims (a file row, the children's background)
      // bubbles here. A nested folder handles its own section first, so it
      // still wins for its own area. While hovered, the whole region is
      // tinted and the header outlined: both say "into this folder".
      <div
        data-tree-row
        data-tree-path={node.path}
        className={`rounded-md transition-colors ${dropOver ? 'bg-accent-soft' : ''}`}
        onDragOver={(e) => {
          if (!accepts || !e.dataTransfer.types.includes(VAULT_PATH_MIME)) return
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = 'move'
          if (!dropOver) setDropOver(true)
        }}
        onDragLeave={(e) => {
          // Leaving for a nested folder's section — its header, its rows or
          // its area — makes that folder the target, so this one dims. Only
          // a move within this section's own parts (its header, a file row,
          // the background) is not leaving it: those belong to it.
          const entered =
            e.relatedTarget instanceof Element ? e.relatedTarget.closest('[data-tree-row]') : null
          const owner =
            entered instanceof HTMLButtonElement
              ? (entered.parentElement?.closest('[data-tree-row]') ?? null)
              : entered
          if (owner === e.currentTarget) return
          setDropOver(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setDropOver(false)
          if (accepts) onDropFiles(node.path)
          // The dragged rows may be gone after the tree refreshes: their
          // dragend would never come.
          onDragEnd()
        }}
      >
        <button
          type="button"
          style={indent}
          // The Research Papers root is a fixed top-level folder.
          draggable={!isResearchRoot}
          onDragStart={(e) => onDragStart(e, node.path)}
          onDragEnd={onDragEnd}
          onClick={(e) => onClick(e, node)}
          onContextMenu={onContextMenu}
          onMouseEnter={(e) => onHoverFile(node, e.currentTarget.getBoundingClientRect())}
          onMouseLeave={onHoverLeave}
          aria-expanded={hasChildren ? isOpen : undefined}
          aria-selected={selected}
          className={`flex w-full cursor-pointer items-center gap-1 rounded-md py-1 pr-2 text-left text-sm text-ink transition-colors hover:bg-black/5 dark:hover:bg-white/10 ${
            selected ? 'bg-accent-soft' : ''
          } ${dropOver ? 'ring-1 ring-inset ring-accent' : ''}`}
        >
          <span className="text-ink-soft">
            {hasChildren ? (
              <ChevronRightIcon
                className={`h-3.5 w-3.5 transition-transform duration-200 ${
                  isOpen ? 'rotate-90' : ''
                }`}
              />
            ) : (
              <span className="inline-block h-3.5 w-3.5" />
            )}
          </span>
          {isResearchRoot ? (
            <LibraryBigIcon className="h-4 w-4 shrink-0 text-accent" />
          ) : isResearchFolder ? (
            <BookTextIcon className="h-4 w-4 shrink-0 text-accent" />
          ) : (
            <FolderIcon className="h-4 w-4 shrink-0 text-accent" />
          )}
          <span className={isResearchRoot ? 'truncate font-semibold' : 'truncate'}>
            {node.name}
          </span>
        </button>
        {hasChildren && (
          <div
            aria-hidden={!isOpen}
            inert={!isOpen}
            className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
              isOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
            }`}
          >
            <div className="min-h-0 overflow-hidden">
              {node.children?.map((child) => (
                <NodeRow
                  key={child.path}
                  node={child}
                  depth={depth + 1}
                  expanded={expanded}
                  researchPaths={researchPaths}
                  selectedPaths={selectedPaths}
                  activeRelPath={activeRelPath}
                  onClick={onClick}
                  onPinFile={onPinFile}
                  onHoverFile={onHoverFile}
                  onHoverLeave={onHoverLeave}
                  suppressTooltip={suppressTooltip}
                  acceptsDrop={acceptsDrop}
                  onDragStart={onDragStart}
                  onDragEnd={onDragEnd}
                  onDropFiles={onDropFiles}
                  onFileContextMenu={onFileContextMenu}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <button
      type="button"
      data-tree-row
      data-tree-path={node.path}
      style={indent}
      draggable
      onDragStart={(e) => onDragStart(e, node.path)}
      onDragEnd={onDragEnd}
      onClick={(e) => onClick(e, node)}
      onDoubleClick={() => onPinFile(node.path)}
      onContextMenu={onContextMenu}
      onMouseEnter={(e) => {
        if (!suppressTooltip) onHoverFile(node, e.currentTarget.getBoundingClientRect())
      }}
      onMouseLeave={onHoverLeave}
      aria-selected={selected}
      className={`flex w-full cursor-pointer items-center gap-1 rounded-md py-1 pr-2 text-left text-sm transition-colors hover:bg-black/5 dark:hover:bg-white/10 ${
        isActive
          ? 'bg-accent-soft font-medium text-accent'
          : selected
            ? 'bg-accent-soft'
            : 'text-ink'
      }`}
    >
      <span className="inline-block h-3.5 w-3.5 shrink-0" />
      {isPdf ? (
        <PdfIcon className="h-4 w-4 shrink-0 text-danger" />
      ) : isMd ? (
        <MarkdownIcon className="h-4 w-4 shrink-0 text-accent" />
      ) : isImage ? (
        <ImageIcon className="h-4 w-4 shrink-0 text-ok" label={fileExtLabel(node.path)} />
      ) : isVideo ? (
        <VideoIcon
          className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
          label={fileExtLabel(node.path)}
        />
      ) : (
        <FileIcon className="h-4 w-4 shrink-0 text-ink-soft" />
      )}
      <span className="truncate">{node.name}</span>
    </button>
  )
}

/**
 * The vault's file tree. One click opens a file (a preview tab) or expands a
 * folder; ⌘/Ctrl-click toggles a row in the selection and ⇧-click takes the
 * range from the row last clicked, ⌘/Ctrl-A takes everything (as in Finder and
 * Explorer). The selection is what a drag moves and what the context menu's
 * Open / Open in default app / Delete act on.
 */
export function FileTree({
  tree,
  activeRelPath,
  onOpenFile,
  onPinFile
}: FileTreeProps): React.JSX.Element {
  const { openFile, moveManyInto, trashPaths, openPathExternal, revealPath } = useVault()
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [tooltip, setTooltip] = useState<{ relPath: string; x: number; y: number } | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  // The active tab's row is marked in the tree — until a click on the empty
  // space below the rows unmarks it (the tab stays open; no row shows as
  // current). A click on a row, or a different file becoming active, marks
  // again.
  const [unmarkedActive, setUnmarkedActive] = useState<string | null>(null)
  // The row last clicked, plainly or with ⌘/Ctrl: where a ⇧-click range starts.
  const anchorPath = useRef<string | null>(null)
  // The selection for handlers that run between renders (the menu's choices).
  const selectedRef = useRef<Set<string>>(new Set())
  // The rows being dragged (empty when none): what the folder rows and the
  // root zone test drops against, and while set the tooltip is suppressed —
  // mouseleave never fires mid-drag, so it would otherwise stay visible.
  const [draggingPaths, setDraggingPaths] = useState<string[]>([])
  // A row dragged over the empty space below the tree: that is the root.
  const [rootOver, setRootOver] = useState(false)
  const tooltipTimer = useRef<number | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  // Once a tooltip has been shown, hovering other files in the tree shows
  // theirs instantly; the delay only applies to the first hover after the
  // pointer re-enters the tree view.
  const tooltipArmed = useRef(false)
  // The Research Papers root is expanded on first sight, but a manual
  // collapse by the user is respected (no re-expansion on tree refreshes).
  const autoExpanded = useRef(new Set<string>())

  const hideTooltip = (): void => {
    if (tooltipTimer.current !== null) window.clearTimeout(tooltipTimer.current)
    tooltipTimer.current = null
    setTooltip(null)
  }

  const endDrag = (): void => {
    setDraggingPaths([])
    setRootOver(false)
  }

  const showTooltip = (node: VaultNode, rect: DOMRect): void => {
    if (draggingPaths.length > 0) return
    if (tooltipTimer.current !== null) window.clearTimeout(tooltipTimer.current)
    const delay = tooltipArmed.current ? 0 : 1000
    tooltipTimer.current = window.setTimeout(() => {
      tooltipArmed.current = true
      // Anchor the tooltip just outside the sidebar's right edge, vertically
      // aligned with the hovered row; clamp so it never runs off the window.
      const rootRight = treeRef.current?.getBoundingClientRect().right ?? rect.right
      const x = Math.max(8, Math.min(rootRight + 8, window.innerWidth - 464))
      setTooltip({
        relPath: node.path,
        x,
        y: rect.top - 4
      })
    }, delay)
  }

  useEffect(() => {
    return () => {
      if (tooltipTimer.current !== null) window.clearTimeout(tooltipTimer.current)
    }
  }, [tree])

  const children = useMemo(() => tree.root.children ?? [], [tree])
  // Pin the Research Papers root above everything else (stable for the rest).
  const ordered = useMemo(
    () =>
      [...children].sort((a, b) => {
        const aResearch = a.kind === 'directory' && a.name === RESEARCH_PAPERS_DIR
        const bResearch = b.kind === 'directory' && b.name === RESEARCH_PAPERS_DIR
        return aResearch === bResearch ? 0 : aResearch ? -1 : 1
      }),
    [children]
  )

  // Every row in display order: what a ⇧-click range and ⌘A cover.
  const flatPaths = useMemo(() => {
    const out: string[] = []
    const walk = (node: VaultNode): void => {
      out.push(node.path)
      node.children?.forEach(walk)
    }
    ordered.forEach(walk)
    return out
  }, [ordered])

  // The selection as used: rows that vanished (moved, deleted) drop out of it.
  const selectedNow = useMemo(() => {
    const present = new Set(flatPaths)
    let changed = false
    const next = new Set<string>()
    for (const path of selected) {
      if (present.has(path)) next.add(path)
      else changed = true
    }
    return changed ? next : selected
  }, [selected, flatPaths])
  // ...and that is what handlers running between renders (the menu's
  // choices) read.
  useEffect(() => {
    selectedRef.current = selectedNow
  }, [selectedNow])
  // The row shown as current: the active tab's file, unless unmarked.
  const markedActive = unmarkedActive === activeRelPath ? null : activeRelPath

  // Default-expand the Research Papers root so the paper list is visible.
  useEffect(() => {
    const researchRoot = children.find(
      (child) => child.kind === 'directory' && child.name === RESEARCH_PAPERS_DIR
    )
    if (researchRoot && !autoExpanded.current.has(researchRoot.path)) {
      autoExpanded.current.add(researchRoot.path)
      setExpanded((prev) => new Set(prev).add(researchRoot.path))
    }
  }, [children])

  // Directories that directly contain a PDF are research paper folders —
  // but only inside the Research Papers root; elsewhere folders are plain.
  const researchPaths = useMemo(() => {
    const paths = new Set<string>()
    const walk = (node: VaultNode): void => {
      if (node.kind !== 'directory') return
      if (
        (node.path === RESEARCH_PAPERS_DIR || node.path.startsWith(`${RESEARCH_PAPERS_DIR}/`)) &&
        (node.children ?? []).some((c) => c.kind === 'file' && isPdfFile(c.path))
      ) {
        paths.add(node.path)
      }
      node.children?.forEach(walk)
    }
    walk(tree.root)
    return paths
  }, [tree])

  // Research folder click: open the notes file named exactly like the folder,
  // and expand it exclusively — at most one research folder stays expanded.
  const openResearchFolder = useCallback(
    (node: VaultNode): void => {
      const isOpen = expanded.has(node.path)
      setExpanded((prev) => {
        const next = new Set(prev)
        for (const p of researchPaths) {
          if (p !== node.path) next.delete(p)
        }
        if (isOpen) {
          next.delete(node.path)
        } else {
          next.add(node.path)
        }
        return next
      })
      const mdPath = `${node.path}/${node.name}.md`
      if ((node.children ?? []).some((c) => c.kind === 'file' && c.path === mdPath)) {
        onOpenFile(mdPath)
      }
    },
    [expanded, researchPaths, onOpenFile]
  )

  const findNode = useCallback(
    (relPath: string): VaultNode | null => {
      const find = (node: VaultNode): VaultNode | null => {
        if (node.path === relPath) return node
        for (const child of node.children ?? []) {
          const hit = find(child)
          if (hit !== null) return hit
        }
        return null
      }
      return find(tree.root)
    },
    [tree]
  )

  // "Open" on a folder: expand it (a research folder as a click does).
  const openFolder = useCallback(
    (node: VaultNode): void => {
      if (researchPaths.has(node.path)) openResearchFolder(node)
      else setExpanded((prev) => new Set(prev).add(node.path))
    },
    [researchPaths, openResearchFolder]
  )

  // A click on a folder toggles it (a research folder exclusively, with its
  // notes) — what collapsed it before the selection work, and still does.
  const clickFolder = useCallback(
    (node: VaultNode): void => {
      if (researchPaths.has(node.path)) {
        openResearchFolder(node)
        return
      }
      setExpanded((prev) => {
        const next = new Set(prev)
        if (next.has(node.path)) next.delete(node.path)
        else next.add(node.path)
        return next
      })
    },
    [researchPaths, openResearchFolder]
  )

  // A click anywhere in the tree that is not on a row (the empty space below
  // the rows, the margin around it): nothing is selected and no row shows as
  // current.
  const clearSelection = (): void => {
    setSelected(new Set())
    setUnmarkedActive(activeRelPath)
  }

  // A click on a row. ⌘/Ctrl toggles it in the selection and ⇧ takes the range
  // from the anchor — neither opens anything; a plain click selects the row
  // alone and opens it (a file) or expands it (a folder).
  const rowClick = (e: React.MouseEvent, node: VaultNode): void => {
    hideTooltip()
    setUnmarkedActive(null)
    const path = node.path
    if (e.shiftKey && anchorPath.current !== null) {
      const a = flatPaths.indexOf(anchorPath.current)
      const b = flatPaths.indexOf(path)
      if (a !== -1 && b !== -1) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        setSelected(new Set(flatPaths.slice(lo, hi + 1)))
      }
      return
    }
    if (e.metaKey || e.ctrlKey) {
      setSelected((prev) => {
        const next = new Set(prev)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return next
      })
      anchorPath.current = path
      return
    }
    setSelected(new Set([path]))
    anchorPath.current = path
    if (node.kind === 'directory') clickFolder(node)
    else onOpenFile(path)
  }

  // A drag carries the pressed row's whole selection — unless it isn't part of
  // it, in which case it drags alone (and becomes the selection), as in
  // Finder. The fixed Research Papers root never moves: its header isn't
  // draggable, and should a dragstart still fire from it, it carries nothing.
  const startDrag = (e: React.DragEvent, path: string): void => {
    const many = (selectedNow.has(path) ? [...selectedNow] : [path]).filter(
      (p) => p !== RESEARCH_PAPERS_DIR
    )
    if (!selectedNow.has(path)) {
      setSelected(new Set([path]))
      anchorPath.current = path
    }
    e.dataTransfer.setData(VAULT_PATH_MIME, path)
    if (many.length > 1) e.dataTransfer.setData(VAULT_PATHS_MIME, many.join('\n'))
    // The editor references a dropped file (copy); the tree moves it.
    e.dataTransfer.effectAllowed = 'copyMove'
    setDraggingPaths(many)
    hideTooltip()
  }
  const acceptsDrop = useCallback(
    (dir: string): boolean => draggingPaths.some((p) => canDropInto(p, dir)),
    [draggingPaths]
  )
  const dropFiles = (dir: string): void => {
    const moving = draggingPaths.filter((p) => canDropInto(p, dir))
    endDrag()
    if (moving.length > 0) void moveManyInto(moving, dir)
  }

  // Right-click: the native menu at the pointer (main process). On an
  // unselected row it selects that row alone; the menu then acts on the
  // selection — Open / Open in default app / Delete on all of it (Delete says
  // how many), Show in Finder and "Paste as citation" on the row clicked.
  const openMenu = useCallback(
    (_e: React.MouseEvent, node: VaultNode): void => {
      const inSelection = selectedNow.has(node.path)
      if (!inSelection) {
        setSelected(new Set([node.path]))
        anchorPath.current = node.path
      }
      void window.api.app.showFileMenu({
        relPath: node.path,
        kind: node.kind,
        selectionCount: inSelection ? selectedNow.size : 1
      })
    },
    [selectedNow]
  )

  // What a file menu chose — one opened on a row of this tree, or on a link in
  // the open note (MarkdownViewer, which resolves the link and asks for the
  // same menu): files open in new tabs, folders expand; the rest goes to the
  // vault context, which owns the tabs and reports failures. Open / Open in
  // default app / Delete cover what the menu was built for (`selectionCount`):
  // the whole selection when the row is part of one, a link's target alone.
  // The fixed Research Papers root is never moved or deleted in bulk.
  useEffect(
    () =>
      window.api.app.onFileAction(({ action, relPath, selectionCount }) => {
        const selection = selectedRef.current
        const targets =
          selectionCount > 1 && selection.has(relPath)
            ? [...selection].filter((p) => p !== RESEARCH_PAPERS_DIR)
            : [relPath]
        if (action === 'open') {
          setUnmarkedActive(null)
          for (const path of targets) {
            const node = findNode(path)
            if (node === null) continue
            if (node.kind === 'directory') openFolder(node)
            else openFile(path, false)
          }
        } else if (action === 'openExternal') {
          for (const path of targets) void openPathExternal(path)
        } else if (action === 'reveal') void revealPath(relPath)
        else void trashPaths(targets)
      }),
    [findNode, openFile, openFolder, openPathExternal, revealPath, trashPaths]
  )

  // Over a row, the row decides (a folder takes the drop, a file doesn't);
  // over the empty space below, the root does.
  const onRootDragOver = (e: React.DragEvent<HTMLDivElement>): void => {
    if (e.target instanceof Element && e.target.closest('[data-tree-row]') !== null) {
      setRootOver(false)
      return
    }
    if (!acceptsDrop('') || !e.dataTransfer.types.includes(VAULT_PATH_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!rootOver) setRootOver(true)
  }
  const onRootDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    if (e.target instanceof Element && e.target.closest('[data-tree-row]') !== null) return
    e.preventDefault()
    dropFiles('')
  }
  // ⌘/Ctrl-A selects every row (the tree has focus once a row was clicked).
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      setSelected(new Set(flatPaths))
    }
  }

  return (
    <>
      <div
        ref={treeRef}
        className="flex h-full flex-col"
        onMouseLeave={(): void => {
          tooltipArmed.current = false
          hideTooltip()
        }}
        onKeyDown={onKeyDown}
        onClick={(e): void => {
          // Rows handle their own clicks; anything else is the empty space.
          if (e.target instanceof Element && e.target.closest('[data-tree-row]') !== null) return
          clearSelection()
        }}
        onDragOver={onRootDragOver}
        onDragLeave={(e): void => {
          // Leaving for a child (a row) is not leaving the tree.
          if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
          setRootOver(false)
        }}
        onDrop={onRootDrop}
      >
        {children.length === 0 && (
          <p className="px-3 py-4 text-xs text-ink-soft">This folder is empty.</p>
        )}
        {ordered.map((child) => (
          <NodeRow
            key={child.path}
            node={child}
            depth={0}
            expanded={expanded}
            researchPaths={researchPaths}
            selectedPaths={selectedNow}
            activeRelPath={markedActive}
            onClick={rowClick}
            onPinFile={onPinFile}
            onHoverFile={showTooltip}
            onHoverLeave={hideTooltip}
            suppressTooltip={draggingPaths.length > 0}
            acceptsDrop={acceptsDrop}
            onDragStart={startDrag}
            onDragEnd={endDrag}
            onDropFiles={dropFiles}
            onFileContextMenu={openMenu}
          />
        ))}
        {/* The space below the rows drops onto the vault root (and, like any
          click off the rows, clears the selection — the tree handles that). */}
        <div
          aria-hidden
          className={`m-1 min-h-6 flex-1 rounded-md border border-dashed p-2 text-xs transition-colors ${
            rootOver
              ? 'border-accent bg-accent-soft text-accent'
              : 'border-transparent text-ink-soft'
          }`}
        >
          {rootOver && 'Move to the vault root'}
        </div>
      </div>
      {tooltip && (
        <div
          className="pointer-events-none fixed z-50 max-w-md break-all rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink shadow-lg"
          style={{ left: tooltip.x, top: tooltip.y }}
        >
          {tooltip.relPath}
        </div>
      )}
    </>
  )
}
