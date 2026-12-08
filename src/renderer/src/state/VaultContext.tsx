import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  SessionTab,
  Theme,
  TreeChange,
  VaultNode,
  VaultSession,
  VaultSummary,
  VaultTree
} from '@shared/types'
import { vaultClient } from '@renderer/lib/vaultClient'
import { baseName } from '../lib/ui'
import { useToast } from './ToastContext'
import { getMarkdownHost, type MarkdownHost } from '../components/workspace/markdown/host'
import { isNoteDirty, lastSavedBody } from '../components/workspace/markdown/editorRegistry'
import { parseFrontmatter } from '../components/workspace/markdown/frontmatter'

export interface ActiveVault {
  vault: VaultSummary
  session: VaultSession
  tree: VaultTree
}

interface VaultContextValue {
  ready: boolean
  vaults: VaultSummary[]
  active: ActiveVault | null
  theme: Theme
  setTheme(theme: Theme): void
  openVault(id: string): Promise<boolean>
  createExisting(path: string): Promise<VaultSummary>
  createNew(name: string, parentPath: string): Promise<VaultSummary>
  renameVault(id: string, name: string): Promise<VaultSummary>
  removeVault(id: string, deleteFromDisk: boolean): Promise<null>
  relinkVault(id: string, newPath: string): Promise<VaultSummary>
  openFile(relPath: string, preview?: boolean, page?: number, search?: string, len?: number): void
  pinFile(relPath: string): void
  pinTab(tabId: string): void
  reorderTab(draggedId: string, toIndex: number): void
  closeTab(tabId: string): void
  activateTab(tabId: string): void
  refreshTree(): Promise<void>
  /** Moves a file or folder (by path) into the folder at `dirRelPath` ('' =
   * the vault root), keeping its name; tabs open on it follow it. */
  /** Moves files and/or folders into the folder at `dirRelPath` ('' = the vault
   * root), keeping their names; tabs open on them follow. Failures (a name
   * clash) are reported per item; the rest still move. */
  moveManyInto(fromRelPaths: string[], dirRelPath: string): Promise<boolean>
  /** Moves files and/or folders to the Trash; tabs open on them (or inside
   * them) close. Failures are reported per item. */
  trashPaths(relPaths: string[]): Promise<boolean>
  /** Opens a vault file or folder in the system's default app. */
  openPathExternal(relPath: string): Promise<void>
  /** Shows a vault file or folder in the system's file manager. */
  revealPath(relPath: string): Promise<void>
}

const VaultContext = createContext<VaultContextValue | null>(null)

function sortVaults(vaults: VaultSummary[]): VaultSummary[] {
  return [...vaults].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))
}

function uid(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark')
  localStorage.setItem('rd-theme', theme)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Whether `relPath` is `dir` itself or lies inside it. */
function underPath(relPath: string, dir: string): boolean {
  return relPath === dir || relPath.startsWith(`${dir}/`)
}

/** Every path in the tree, in reading order. */
function treePaths(tree: VaultTree): Set<string> {
  const out = new Set<string>()
  const walk = (node: VaultNode): void => {
    for (const child of node.children ?? []) {
      out.add(child.path)
      walk(child)
    }
  }
  walk(tree.root)
  return out
}

/** The session with tabs whose files are gone closed — the active one yields
 * to its neighbour, as a closed tab does — or the same object when nothing
 * changed. Skipped on a truncated tree: a missing row may just be beyond the
 * scan's cap. */
function withoutVanishedTabs(
  session: VaultSession,
  present: Set<string>,
  truncated: boolean
): VaultSession {
  if (truncated) return session
  const tabs = session.tabs.filter((tab) => present.has(tab.relPath))
  if (tabs.length === session.tabs.length) return session
  let activeTabId = session.activeTabId
  if (activeTabId !== null && !tabs.some((tab) => tab.id === activeTabId)) {
    const index = session.tabs.findIndex((tab) => tab.id === activeTabId)
    const neighbor = tabs[Math.min(index, tabs.length - 1)]
    activeTabId = neighbor ? neighbor.id : null
  }
  return { ...session, tabs, activeTabId }
}

/** Reloads the open note when the change reported for its file is an outside
 * one: the body on disk differs from what was last loaded or saved (the
 * viewer records each). Our own write reads back the same and is skipped;
 * pending edits are never replaced. */
async function reloadNoteIfChangedOnDisk(vaultId: string, host: MarkdownHost): Promise<void> {
  const saved = lastSavedBody(host.relPath)
  // Nothing recorded: the viewer has not finished loading — leave it to.
  if (saved === undefined || isNoteDirty(host.relPath)) return
  const res = await window.api.vault.readFile({ id: vaultId, relPath: host.relPath })
  if (!res.ok) return
  const body = parseFrontmatter(new TextDecoder('utf-8').decode(res.data)).body
  if (body.trim() === saved.trim()) return
  // The read took a moment: the user may have switched notes or started
  // typing since — only the same, idle note reloads.
  const now = getMarkdownHost()
  if (now === null || now.relPath !== host.relPath || isNoteDirty(host.relPath)) return
  host.reloadBody()
}

export function VaultProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [ready, setReady] = useState(false)
  const [vaults, setVaults] = useState<VaultSummary[]>([])
  const [active, setActive] = useState<ActiveVault | null>(null)
  // The active vault as seen by handlers running between renders (the tree
  // sync below); kept current after each render.
  const activeRef = useRef<ActiveVault | null>(null)
  useEffect(() => {
    activeRef.current = active
  }, [active])
  const [theme, setThemeState] = useState<Theme>('light')
  // Failures (opening a vault, reading its tree, booting) are reported as
  // toasts — they show wherever the user is.
  const toast = useToast()
  const saveTimer = useRef<number | null>(null)

  const refreshList = useCallback(async (): Promise<void> => {
    const list = await vaultClient.list()
    setVaults(sortVaults(list.vaults))
  }, [])

  const openVault = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        const opened = await vaultClient.open(id)
        setActive(opened)
        await refreshList()
        return true
      } catch (err) {
        toast.push('error', errorMessage(err))
        return false
      }
    },
    [refreshList, toast]
  )

  // Boot: load settings + vault list, auto-open the last used vault.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const settings = await vaultClient.getSettings()
        if (!cancelled) {
          setThemeState(settings.theme)
          applyTheme(settings.theme)
        }
      } catch {
        // Fall back to the light theme / localStorage cache.
      }
      try {
        const list = await vaultClient.list()
        if (cancelled) return
        setVaults(sortVaults(list.vaults))
        const target = list.vaults.find((v) => v.id === list.lastVaultId)
        if (target && target.status === 'ok') {
          const opened = await vaultClient.open(target.id)
          if (!cancelled) setActive(opened)
        }
      } catch (err) {
        if (!cancelled) toast.push('error', errorMessage(err))
      } finally {
        if (!cancelled) setReady(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [toast])

  // Chosen explicitly from the settings page: applied at once, then persisted
  // (fire-and-forget — the next launch reads it back). Outside the state
  // updater so a StrictMode double-invoke never repeats the side effects.
  const setTheme = useCallback((next: Theme): void => {
    setThemeState(next)
    applyTheme(next)
    vaultClient.setTheme(next).catch(() => undefined)
  }, [])

  const persistSession = useCallback((vaultId: string, session: VaultSession): void => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void vaultClient.saveSession(vaultId, session)
    }, 500)
  }, [])

  const mutateSession = useCallback(
    (mutate: (session: VaultSession) => VaultSession): void => {
      setActive((prev) => {
        if (!prev) return prev
        const session = mutate(prev.session)
        persistSession(prev.vault.id, session)
        return { ...prev, session }
      })
    },
    [persistSession]
  )

  const openFile = useCallback(
    (relPath: string, preview = true, page?: number, search?: string, len?: number): void => {
      mutateSession((session) => {
        const existing = session.tabs.find((t) => t.relPath === relPath)
        if (existing) {
          // Already open: activate it. A pinned tab is never downgraded to
          // preview by clicking; a preview tab stays preview. A page target
          // (a citation) is stored on the tab — with the passage to highlight
          // and its length, or none when the target carries no search key —
          // so the viewer scrolls to it. A target without a length clears a
          // stale one.
          const tabs = session.tabs.map((t) =>
            t.id === existing.id
              ? {
                  ...t,
                  ...(preview ? {} : { pinned: true }),
                  ...(page === undefined ? {} : { page, search, len })
                }
              : t
          )
          return { ...session, tabs, activeTabId: existing.id }
        }
        const newTab: SessionTab = {
          id: uid(),
          relPath,
          pinned: !preview,
          ...(page === undefined ? {} : { page, search, len })
        }
        // VS Code style: at most one preview tab. Previewing a new file
        // replaces the existing preview tab in place; otherwise the tab is
        // inserted right after the active one.
        const previewIndex = session.tabs.findIndex((t) => !t.pinned)
        let tabs: SessionTab[]
        if (preview && previewIndex !== -1) {
          tabs = session.tabs.map((t, i) => (i === previewIndex ? newTab : t))
        } else if (!preview) {
          tabs = [...session.tabs, newTab]
        } else {
          const activeIndex = session.tabs.findIndex((t) => t.id === session.activeTabId)
          tabs =
            activeIndex === -1
              ? [...session.tabs, newTab]
              : [
                  ...session.tabs.slice(0, activeIndex + 1),
                  newTab,
                  ...session.tabs.slice(activeIndex + 1)
                ]
        }
        return { ...session, tabs, activeTabId: newTab.id }
      })
    },
    [mutateSession]
  )

  const pinFile = useCallback(
    (relPath: string): void => {
      openFile(relPath, false)
    },
    [openFile]
  )

  const pinTab = useCallback(
    (tabId: string): void => {
      mutateSession((session) => ({
        ...session,
        tabs: session.tabs.map((t) => (t.id === tabId ? { ...t, pinned: true } : t))
      }))
    },
    [mutateSession]
  )

  const reorderTab = useCallback(
    (draggedId: string, toIndex: number): void => {
      mutateSession((session) => {
        const fromIndex = session.tabs.findIndex((t) => t.id === draggedId)
        if (fromIndex === -1 || toIndex < 0 || toIndex >= session.tabs.length) return session
        if (fromIndex === toIndex) return session
        const moved = session.tabs[fromIndex]
        const remaining = session.tabs.filter((_, i) => i !== fromIndex)
        const adjustedTo = toIndex > fromIndex ? toIndex - 1 : toIndex
        const insertAt = Math.max(0, Math.min(adjustedTo, remaining.length))
        const tabs = [...remaining.slice(0, insertAt), moved, ...remaining.slice(insertAt)]
        return { ...session, tabs }
      })
    },
    [mutateSession]
  )

  const closeTab = useCallback(
    (tabId: string): void => {
      mutateSession((session) => {
        const index = session.tabs.findIndex((t) => t.id === tabId)
        if (index === -1) return session
        const tabs = session.tabs.filter((t) => t.id !== tabId)
        let activeTabId = session.activeTabId
        if (session.activeTabId === tabId) {
          const neighbor = tabs[Math.min(index, tabs.length - 1)]
          activeTabId = neighbor ? neighbor.id : null
        }
        return { ...session, tabs, activeTabId }
      })
    },
    [mutateSession]
  )

  const activateTab = useCallback(
    (tabId: string): void => {
      mutateSession((session) =>
        session.tabs.some((t) => t.id === tabId) ? { ...session, activeTabId: tabId } : session
      )
    },
    [mutateSession]
  )

  const createExisting = useCallback(
    async (path: string): Promise<VaultSummary> => {
      const summary = await vaultClient.createExisting(path)
      const opened = await vaultClient.open(summary.id)
      setActive(opened)
      await refreshList()
      return summary
    },
    [refreshList]
  )

  const createNew = useCallback(
    async (name: string, parentPath: string): Promise<VaultSummary> => {
      const summary = await vaultClient.createNew(name, parentPath)
      const opened = await vaultClient.open(summary.id)
      setActive(opened)
      await refreshList()
      return summary
    },
    [refreshList]
  )

  const renameVault = useCallback(async (id: string, name: string): Promise<VaultSummary> => {
    const summary = await vaultClient.rename(id, name)
    setVaults((prev) => prev.map((v) => (v.id === id ? summary : v)))
    setActive((prev) => (prev && prev.vault.id === id ? { ...prev, vault: summary } : prev))
    return summary
  }, [])

  const removeVault = useCallback(
    async (id: string, deleteFromDisk: boolean): Promise<null> => {
      const result = await vaultClient.remove(id, deleteFromDisk)
      setActive((prev) => (prev && prev.vault.id === id ? null : prev))
      await refreshList()
      return result
    },
    [refreshList]
  )

  const relinkVault = useCallback(async (id: string, newPath: string): Promise<VaultSummary> => {
    const summary = await vaultClient.relink(id, newPath)
    setVaults((prev) => prev.map((v) => (v.id === id ? summary : v)))
    return summary
  }, [])

  const refreshTree = useCallback(async (): Promise<void> => {
    if (!active) return
    try {
      const tree = await vaultClient.readTree(active.vault.id)
      setActive((prev) => (prev && prev.vault.id === active.vault.id ? { ...prev, tree } : prev))
    } catch (err) {
      toast.push('error', errorMessage(err))
    }
  }, [active, toast])

  // The tree follows the disk: the main process watches the vault and sends
  // each rescanned tree (fs/vaultWatcher.ts) — files added, removed, renamed
  // or moved in Finder, by another editor or a sync client show up without a
  // refresh. A tree that differs from the one shown replaces it, closing tabs
  // whose files are gone; and the open note reloads when its own file is among
  // the changes, unless it has unsaved edits or the change was our own save.
  useEffect(
    () =>
      window.api.vault.onTreeChanged((change: TreeChange) => {
        const current = activeRef.current
        if (current === null || current.vault.id !== change.id) return
        const present = treePaths(change.tree)
        if (JSON.stringify(current.tree) !== JSON.stringify(change.tree)) {
          setActive((prev) => {
            if (prev === null || prev.vault.id !== change.id) return prev
            const session = withoutVanishedTabs(prev.session, present, change.tree.truncated)
            if (session !== prev.session) persistSession(change.id, session)
            return { ...prev, session, tree: change.tree }
          })
        }
        const host = getMarkdownHost()
        if (host === null || host.vaultId !== change.id) return
        if (!change.changed.includes(host.relPath) || !present.has(host.relPath)) return
        void reloadNoteIfChangedOnDisk(change.id, host)
      }),
    [persistSession]
  )

  const moveManyInto = useCallback(
    async (fromRelPaths: string[], dirRelPath: string): Promise<boolean> => {
      if (!active || fromRelPaths.length === 0) return false
      // Each moves under its own name; one that can't (a clash) is reported,
      // the others still move.
      const moves: { from: string; to: string }[] = []
      const failures: string[] = []
      for (const from of fromRelPaths) {
        const name = baseName(from)
        const to = dirRelPath === '' ? name : `${dirRelPath}/${name}`
        if (to === from) continue
        try {
          await vaultClient.move(active.vault.id, from, to)
          moves.push({ from, to })
        } catch (err) {
          failures.push(`Could not move “${name}”: ${errorMessage(err)}`)
        }
      }
      if (moves.length > 0) {
        // Tabs open on a moved file — or on anything inside a moved folder —
        // follow it to the new path.
        mutateSession((session) => ({
          ...session,
          tabs: session.tabs.map((t) => {
            let relPath = t.relPath
            for (const { from, to } of moves) {
              if (relPath === from || relPath.startsWith(`${from}/`)) {
                relPath = to + relPath.slice(from.length)
              }
            }
            return relPath === t.relPath ? t : { ...t, relPath }
          })
        }))
        await refreshTree()
      }
      // A successful move is its own feedback (the row is where it was
      // dropped); only failures are announced.
      for (const failure of failures) toast.push('error', failure)
      return failures.length === 0
    },
    [active, mutateSession, refreshTree, toast]
  )

  const trashPaths = useCallback(
    async (relPaths: string[]): Promise<boolean> => {
      if (!active || relPaths.length === 0) return false
      const removed: string[] = []
      const failures: string[] = []
      for (const relPath of relPaths) {
        try {
          await vaultClient.trash(active.vault.id, relPath)
          removed.push(relPath)
        } catch (err) {
          failures.push(`Could not delete “${baseName(relPath)}”: ${errorMessage(err)}`)
        }
      }
      if (removed.length > 0) {
        // Tabs open on a deleted file — or inside a deleted folder — go with
        // it; the active one yields to its neighbor, as a closed tab does.
        mutateSession((session) => {
          const tabs = session.tabs.filter((t) => !removed.some((d) => underPath(t.relPath, d)))
          let activeTabId = session.activeTabId
          if (!tabs.some((t) => t.id === activeTabId)) {
            const index = session.tabs.findIndex((t) => t.id === session.activeTabId)
            const neighbor = tabs[Math.min(index, tabs.length - 1)]
            activeTabId = neighbor ? neighbor.id : null
          }
          return { ...session, tabs, activeTabId }
        })
        await refreshTree()
      }
      // A successful delete is its own feedback (the row is gone); only
      // failures are announced.
      for (const failure of failures) toast.push('error', failure)
      return failures.length === 0
    },
    [active, mutateSession, refreshTree, toast]
  )

  const openPathExternal = useCallback(
    async (relPath: string): Promise<void> => {
      if (!active) return
      try {
        await vaultClient.openPath(active.vault.id, relPath)
      } catch (err) {
        toast.push('error', `Could not open “${baseName(relPath)}”: ${errorMessage(err)}`)
      }
    },
    [active, toast]
  )

  const revealPath = useCallback(
    async (relPath: string): Promise<void> => {
      if (!active) return
      const res = await window.api.vault.revealPath({ absPath: `${active.vault.path}/${relPath}` })
      if (!res.ok)
        toast.push('error', `Could not show “${baseName(relPath)}”: ${res.error.message}`)
    },
    [active, toast]
  )

  const value: VaultContextValue = {
    ready,
    vaults,
    active,
    theme,
    setTheme,
    openVault,
    createExisting,
    createNew,
    renameVault,
    removeVault,
    relinkVault,
    openFile,
    pinFile,
    pinTab,
    reorderTab,
    closeTab,
    activateTab,
    refreshTree,
    moveManyInto,
    trashPaths,
    openPathExternal,
    revealPath
  }

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components -- context hook paired with its provider
export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext)
  if (!ctx) throw new Error('useVault must be used within VaultProvider')
  return ctx
}
