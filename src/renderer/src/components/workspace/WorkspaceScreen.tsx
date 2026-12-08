import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType } from 'react'
import type { VaultNode } from '@shared/types'
import { useVault } from '../../state/VaultContext'
import { useToast } from '../../state/ToastContext'
import {
  baseName,
  humanSize,
  isImageFile,
  isMarkdownFile,
  isPdfFile,
  isVideoFile
} from '../../lib/ui'
import { forgetScroll, pruneScrollMemory } from '../../lib/scrollMemory'
import { TabBar } from './TabBar'
import { FileTree } from './FileTree'
import { MarkdownViewer } from './MarkdownViewer'
import { PdfViewer } from './PdfViewer'
import { MediaViewer } from './MediaViewer'
import { VaultSwitcher } from './VaultSwitcher'
import { SettingsScreen } from '../settings/SettingsScreen'
import { pasteAsCitation } from './markdown/pasteCitation'
import { ChevronLeftIcon, FileIcon, FolderIcon, RefreshIcon, SettingsIcon } from '../icons'

interface WorkspaceScreenProps {
  onManage(): void
}

/** Panels the sidebar rail can open to its right. A new group is one entry
 * here plus its panel below; `null` means the rail is alone on screen. */
type SidebarGroup = 'files'

interface SidebarGroupDef {
  id: SidebarGroup
  label: string
  icon: ComponentType<{ className?: string }>
}

const SIDEBAR_GROUPS: SidebarGroupDef[] = [{ id: 'files', label: 'File tree', icon: FolderIcon }]

const SIDEBAR_MIN = 180
const SIDEBAR_MAX = 520
const SIDEBAR_DEFAULT = 288
/** The rail's width (`w-11` in the JSX); the title-bar region starts with it. */
const RAIL_WIDTH = 44
/** Title-bar space right of the rail while no panel is open: the macOS
 * window controls (x 16–68 with hiddenInset) reach past the 44px rail, and
 * the tab strip must not start under them. */
const TITLE_SLACK_MAC = 36
const GROUP_KEY = 'rd-sidebar-group'
const LEGACY_COLLAPSED_KEY = 'rd-sidebar-collapsed'

function isSidebarGroup(value: string): value is SidebarGroup {
  return SIDEBAR_GROUPS.some((group) => group.id === value)
}

function readOpenGroup(): SidebarGroup | null {
  const stored = localStorage.getItem(GROUP_KEY)
  if (stored !== null) return stored === 'none' || !isSidebarGroup(stored) ? null : stored
  // First launch since the rail replaced the collapsing sidebar: carry over
  // whether the sidebar was hidden.
  return localStorage.getItem(LEGACY_COLLAPSED_KEY) === '1' ? null : 'files'
}

function findNode(node: VaultNode, relPath: string): VaultNode | null {
  if (node.path === relPath) return node
  for (const child of node.children ?? []) {
    const found = findNode(child, relPath)
    if (found) return found
  }
  return null
}

export function WorkspaceScreen({ onManage }: WorkspaceScreenProps): React.JSX.Element | null {
  const {
    active,
    vaults,
    openVault,
    openFile,
    pinFile,
    pinTab,
    reorderTab,
    closeTab,
    activateTab,
    refreshTree
  } = useVault()
  const toast = useToast()
  const isMac = window.electron.process.platform === 'darwin'
  const [openGroup, setOpenGroup] = useState<SidebarGroup | null>(readOpenGroup)
  // Storage mirrors the state (also completes the legacy-key migration).
  useEffect(() => {
    localStorage.setItem(GROUP_KEY, openGroup ?? 'none')
    localStorage.removeItem(LEGACY_COLLAPSED_KEY)
  }, [openGroup])
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const stored = Number(localStorage.getItem('rd-sidebar-width'))
    return Number.isFinite(stored) && stored >= SIDEBAR_MIN && stored <= SIDEBAR_MAX
      ? stored
      : SIDEBAR_DEFAULT
  })
  const resizeDrag = useRef<{ startX: number; startWidth: number } | null>(null)
  const [isResizing, setIsResizing] = useState(false)

  // The settings page is a rail view too, exclusive with the panels: while it
  // shows, the panels are collapsed (their state is kept, so they return when
  // the user goes back to a tab) and the tab strip is hidden.
  const [settingsOpen, setSettingsOpen] = useState(false)
  const filesOpen = openGroup === 'files' && !settingsOpen
  const titleSlack = isMac ? TITLE_SLACK_MAC : 0

  /** Rail button: open the group's panel, or close it when already showing;
   * from the settings page, open the panel — which leaves the page. */
  const toggleGroup = (id: SidebarGroup): void => {
    if (settingsOpen) {
      setSettingsOpen(false)
      setOpenGroup(id)
      return
    }
    setOpenGroup(openGroup === id ? null : id)
  }

  const closeSidebar = (): void => {
    setOpenGroup(null)
  }

  // The settings page shows in place of the active tab: any navigation — a
  // tab, a file — simply leaves it.
  const selectTab = useCallback(
    (tabId: string): void => {
      setSettingsOpen(false)
      activateTab(tabId)
    },
    [activateTab]
  )
  const openFileFromTree = useCallback(
    (relPath: string): void => {
      setSettingsOpen(false)
      openFile(relPath)
    },
    [openFile]
  )
  const pinFileFromTree = useCallback(
    (relPath: string): void => {
      setSettingsOpen(false)
      pinFile(relPath)
    },
    [pinFile]
  )

  const persistWidth = (width: number): void => {
    localStorage.setItem('rd-sidebar-width', String(width))
  }

  // "Paste as citation" chosen from a native context menu: in the open note's
  // editor it goes at the caret (the right-click set it); from the file tree
  // it is appended to the note's end, which is then opened to show it.
  const pasteCitation = useCallback(
    async (relPath: string, atCaret: boolean): Promise<void> => {
      if (active === null) return
      const result = await pasteAsCitation(active.vault.id, relPath, atCaret)
      if (result === 'pasted') {
        // The note opens to show the citation — leaving the settings page.
        if (!atCaret) {
          setSettingsOpen(false)
          openFile(relPath, true)
        }
      } else if (result === 'empty') {
        toast.push(
          'info',
          'Nothing to paste as a citation — copy a passage with "Copy as citation", a link or some text first.'
        )
      } else {
        toast.push('error', 'Could not paste the citation into this note.')
      }
    },
    [active, openFile, toast]
  )
  // Subscribed once for the whole workspace; the latest handler is read
  // through a ref, so context callbacks changing identity never resubscribe.
  const pasteRef = useRef(pasteCitation)
  useEffect(() => {
    pasteRef.current = pasteCitation
  }, [pasteCitation])
  useEffect(
    () =>
      window.api.app.onPasteCitation(
        ({ relPath, atCaret }) => void pasteRef.current(relPath, atCaret)
      ),
    []
  )

  const startResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    setIsResizing(true)
    resizeDrag.current = { startX: e.clientX, startWidth: sidebarWidth }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const moveResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = resizeDrag.current
    if (!drag) return
    const next = Math.min(
      SIDEBAR_MAX,
      Math.max(SIDEBAR_MIN, drag.startWidth + (e.clientX - drag.startX))
    )
    setSidebarWidth(next)
  }

  const endResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeDrag.current) return
    resizeDrag.current = null
    setIsResizing(false)
    e.currentTarget.releasePointerCapture(e.pointerId)
    persistWidth(sidebarWidth)
  }

  const resetSidebarWidth = (): void => {
    setSidebarWidth(SIDEBAR_DEFAULT)
    persistWidth(SIDEBAR_DEFAULT)
  }

  // A closed tab forgets its reading position: opening the file again starts
  // from the top.
  const handleCloseTab = useCallback(
    (tabId: string): void => {
      forgetScroll(tabId)
      closeTab(tabId)
    },
    [closeTab]
  )
  // So does a tab that vanished without being closed (a preview tab replaced
  // by the next previewed file).
  useEffect(() => {
    if (active) pruneScrollMemory(new Set(active.session.tabs.map((t) => t.id)))
  }, [active])

  if (!active) return null
  const activeTab = active.session.tabs.find((t) => t.id === active.session.activeTabId) ?? null
  const activeNode = activeTab ? findNode(active.tree.root, activeTab.relPath) : null

  return (
    <div className="flex h-screen flex-col bg-surface text-ink">
      {/* Title bar. The rail's column and the open panel's column continue to
          the top edge (the macOS window controls sit on them); the rest is the
          tab strip — or, with the settings page, one whole raised bar. The
          whole strip drags the window. */}
      <div className="drag-region flex h-9 shrink-0 items-stretch">
        {/* Top-left region: one whole raised block, left empty for the macOS
            window controls, that continues the rail's column (and the open
            panel's) to the top edge — no separator between the two. While the
            panel is closed it still spans the rail plus the slack that keeps
            the first tab clear of the window controls. */}
        <div
          className={`shrink-0 border-b border-line bg-surface-raised motion-reduce:transition-none ${
            isResizing ? '' : 'transition-[width] duration-200 ease-in-out'
          } ${filesOpen ? 'border-r' : ''}`}
          style={{ width: RAIL_WIDTH + (filesOpen ? sidebarWidth : titleSlack) }}
        />
        <div className="flex min-w-0 flex-1 items-stretch">
          {settingsOpen ? (
            // No tabs while the settings page shows: the title bar is one
            // whole raised bar (the block above blends into it — no divider),
            // still draggable.
            <div className="drag-region min-w-0 flex-1 border-b border-line bg-surface-raised" />
          ) : (
            <TabBar
              tabs={active.session.tabs}
              activeTabId={active.session.activeTabId}
              onSelect={selectTab}
              onClose={handleCloseTab}
              onPinTab={pinTab}
              onReorderTab={reorderTab}
            />
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Rail — always shown. Each button opens a panel to the rail's right;
            clicking the open one's button again closes it. Being a drag region,
            every control in here must opt back in with `no-drag` or its clicks
            are swallowed (they would drag the window instead). */}
        <nav
          className="drag-region flex w-11 shrink-0 flex-col items-center gap-1 border-r border-line bg-surface-raised pt-2"
          aria-label="Sidebar"
        >
          {SIDEBAR_GROUPS.map(({ id, label, icon: Icon }) => {
            // Dark while the settings page shows, even if this panel is the
            // open one — it is collapsed for the page.
            const active = openGroup === id && !settingsOpen
            return (
              <button
                key={id}
                type="button"
                title={`${active ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
                aria-pressed={active}
                onClick={() => toggleGroup(id)}
                className={`no-drag flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                  active
                    ? 'bg-accent-soft text-accent'
                    : 'text-ink-soft hover:bg-accent-soft hover:text-accent'
                }`}
              >
                <Icon className="h-5 w-5" />
              </button>
            )
          })}
          <div className="mt-auto flex w-full flex-col items-center gap-1 pb-2">
            <VaultSwitcher
              variant="icon"
              direction="right"
              vaults={vaults}
              activeVaultId={active.vault.id}
              activeName={active.vault.name}
              onOpenVault={(id) => void openVault(id)}
              onManage={onManage}
            />
            <button
              type="button"
              title="Settings"
              aria-pressed={settingsOpen}
              onClick={() => setSettingsOpen((open) => !open)}
              className={`no-drag flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                settingsOpen
                  ? 'bg-accent-soft text-accent'
                  : 'text-ink-soft hover:bg-accent-soft hover:text-accent'
              }`}
            >
              <SettingsIcon className="h-5 w-5" />
            </button>
          </div>
        </nav>

        {/* File tree panel — opens next to the rail. Fixed-width content so it
            clips (instead of reflowing) while animating; collapsed, the panel
            is gone entirely and only the rail remains. */}
        <aside
          className={`relative flex shrink-0 flex-col overflow-hidden bg-surface-raised motion-reduce:transition-none ${
            isResizing ? '' : 'transition-[width] duration-200 ease-in-out'
          }`}
          style={{ width: filesOpen ? sidebarWidth : 0 }}
          inert={!filesOpen}
        >
          <div
            className={`flex min-h-0 flex-1 flex-col border-r border-line transition-opacity duration-200 ${
              filesOpen ? 'opacity-100' : 'pointer-events-none opacity-0'
            }`}
            style={{ width: sidebarWidth }}
          >
            {/* Header row — the window area above is reserved for the macOS
                window controls. */}
            <div className="flex items-center justify-end gap-0.5 px-3 pb-1">
              <button
                type="button"
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-surface-raised hover:text-ink"
                onClick={() => void refreshTree()}
                title="Refresh file tree"
              >
                <RefreshIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-surface-raised hover:text-ink"
                onClick={closeSidebar}
                title="Hide file tree"
              >
                <ChevronLeftIcon className="h-4 w-4" />
              </button>
            </div>
            {active.tree.truncated && (
              <p className="px-3 pb-1 text-[11px] text-danger">
                Listing truncated (depth/size cap). Use Refresh after reorganizing.
              </p>
            )}
            <div className="min-h-0 flex-1 overflow-auto p-1">
              <FileTree
                tree={active.tree}
                activeRelPath={activeTab?.relPath ?? null}
                onOpenFile={openFileFromTree}
                onPinFile={pinFileFromTree}
              />
            </div>
            <div className="border-t border-line px-3 py-2">
              <VaultSwitcher
                variant="full"
                direction="up"
                vaults={vaults}
                activeVaultId={active.vault.id}
                activeName={active.vault.name}
                onOpenVault={(id) => void openVault(id)}
                onManage={onManage}
              />
            </div>
          </div>
          {/* Invisible resize boundary — overlays the panel's right edge. */}
          {filesOpen && (
            <div
              className="absolute right-0 top-0 z-10 h-full w-1.5 cursor-col-resize"
              onPointerDown={startResize}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onDoubleClick={resetSidebarWidth}
              title="Drag to resize — double-click to reset"
            />
          )}
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <main
            className={
              settingsOpen ||
              (activeTab &&
                (isPdfFile(activeTab.relPath) ||
                  isMarkdownFile(activeTab.relPath) ||
                  isImageFile(activeTab.relPath) ||
                  isVideoFile(activeTab.relPath)))
                ? 'selectable min-h-0 flex-1'
                : 'selectable min-h-0 flex-1 overflow-auto p-8'
            }
          >
            {settingsOpen ? (
              <SettingsScreen />
            ) : activeTab && isPdfFile(activeTab.relPath) ? (
              <PdfViewer
                vaultId={active.vault.id}
                relPath={activeTab.relPath}
                tabId={activeTab.id}
                page={activeTab.page}
                search={activeTab.search}
                len={activeTab.len}
              />
            ) : activeTab && isMarkdownFile(activeTab.relPath) ? (
              <MarkdownViewer
                vaultId={active.vault.id}
                relPath={activeTab.relPath}
                tabId={activeTab.id}
              />
            ) : activeTab && (isImageFile(activeTab.relPath) || isVideoFile(activeTab.relPath)) ? (
              <MediaViewer vaultId={active.vault.id} relPath={activeTab.relPath} />
            ) : activeTab ? (
              <div className="mx-auto max-w-xl rounded-xl border border-line bg-surface-raised p-6">
                <div className="flex items-center gap-3">
                  <FileIcon className="h-6 w-6 text-accent" />
                  <h2 className="truncate text-lg font-semibold text-ink">
                    {baseName(activeTab.relPath)}
                  </h2>
                </div>
                <p className="mt-3 font-mono text-xs break-all text-ink-soft">
                  {activeTab.relPath}
                </p>
                <p className="mt-1 text-xs text-ink-soft">Size: {humanSize(activeNode?.size)}</p>
                <p className="mt-4 rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent">
                  The file viewer is coming soon — tabs and session restore are already fully
                  functional.
                </p>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-ink-soft">
                Select a file in the sidebar to open it in a tab.
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  )
}
