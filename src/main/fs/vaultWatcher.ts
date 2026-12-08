import { watch, type FSWatcher } from 'fs'
import type { VaultTree } from '@shared/types'
import { scanVaultTree } from './treeScanner'

/** How long after the last event a rescan runs: a burst of events (a folder
 * moved, a sync client writing many files, one of our own atomic saves —
 * temp file, rename) costs a single scan. */
const DEBOUNCE_MS = 300

/** What the watcher sends the renderer after a rescan: the new tree, and the
 * vault-relative paths whose events led here (the renderer reloads an open
 * note among them — see VaultContext). */
export interface TreeChange {
  id: string
  tree: VaultTree
  changed: string[]
}

/**
 * Keeps the file tree in step with the disk. One `fs.watch` on the vault
 * folder — recursive, which is a single kernel stream on macOS (FSEvents) and
 * Windows (ReadDirectoryChangesW), and one inotify watch per folder on Linux —
 * so it costs nothing while nothing changes (no polling). Events are
 * debounced into a rescan; the renderer hears about it only when something
 * visible changed (or a note did), so the app's own writes (a note autosave,
 * a session save) cost a background scan and little more. Hidden entries never
 * count: the tree does not show them, and the session file under
 * `.researchdeck/` changes on every tab switch.
 */
export class VaultWatcher {
  private watcher: FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private readonly changed = new Set<string>()
  private lastTree: string
  private scanning = false
  private again = false

  constructor(
    readonly id: string,
    private readonly root: string,
    initialTree: VaultTree,
    private readonly notify: (change: TreeChange) => void
  ) {
    this.lastTree = JSON.stringify(initialTree)
    this.start()
  }

  private start(): void {
    try {
      this.watcher = watch(this.root, { recursive: true }, (_type, filename) =>
        this.onEvent(filename)
      )
    } catch {
      // Recursive watching is not available everywhere (older runtimes on
      // Linux): watch the top folder alone rather than nothing.
      try {
        this.watcher = watch(this.root, (_type, filename) => this.onEvent(filename))
      } catch (err) {
        console.error('[vault-watcher] Could not watch the vault:', err)
        return
      }
    }
    this.watcher.on('error', (err) => {
      // The folder went away (the vault was removed) or the watch broke: the
      // next vault open starts a fresh watcher.
      console.warn('[vault-watcher]', err instanceof Error ? err.message : err)
      this.dispose()
    })
  }

  private onEvent(filename: string | Buffer | null): void {
    if (filename !== null) {
      const rel = (typeof filename === 'string' ? filename : filename.toString('utf8'))
        .split('\\')
        .join('/')
      // A dot entry anywhere in the path is hidden from the tree.
      if (rel.split('/').some((part) => part.startsWith('.'))) return
      this.changed.add(rel)
    }
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.rescan()
    }, DEBOUNCE_MS)
  }

  private async rescan(): Promise<void> {
    if (this.scanning) {
      this.again = true
      return
    }
    this.scanning = true
    try {
      const tree = await scanVaultTree(this.root)
      const serialized = JSON.stringify(tree)
      const changed = [...this.changed]
      this.changed.clear()
      // A tree that differs from the last one sent is worth a render. One that
      // does not is still passed on when a note changed — an edit that keeps
      // the byte count leaves the tree identical, but an open note must reload.
      const noteTouched = changed.some((path) => /\.md$/i.test(path))
      if (serialized !== this.lastTree || noteTouched) {
        this.lastTree = serialized
        this.notify({ id: this.id, tree, changed })
      }
    } catch (err) {
      console.error('[vault-watcher] Rescan failed:', err)
    } finally {
      this.scanning = false
      if (this.again) {
        this.again = false
        void this.rescan()
      }
    }
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.watcher?.close()
    this.watcher = null
  }
}
