import type { MenuItemConstructorOptions } from 'electron'
import { RESEARCH_PAPERS_DIR } from '@shared/types'

export type FileAction = 'open' | 'openExternal' | 'reveal' | 'delete'

/** Where a file tree right-click's choices go: `onAction` for Open (in the app)
 * / Open in the default app / Show / Delete (done in the renderer, which owns
 * the tabs and the tree), and `onPasteCitation` for a markdown file (handled
 * by the open note's editor or the workspace). */
export interface FileMenuHandlers {
  onAction(action: FileAction): void
  onPasteCitation(): void
}

/**
 * The file tree's context menu on a file or folder: Open (in a new tab; a
 * folder expands in the tree), Open in the default app, Show in Finder /
 * Explorer / the file manager, Delete (to the Trash — not for the fixed
 * Research Papers root), and for a markdown file "Paste as citation".
 */
export function fileMenuTemplate(
  relPath: string,
  kind: 'file' | 'directory',
  platform: NodeJS.Platform,
  handlers: FileMenuHandlers,
  selectionCount = 1
): MenuItemConstructorOptions[] {
  const showLabel =
    platform === 'darwin'
      ? 'Show in Finder'
      : platform === 'win32'
        ? 'Show in Explorer'
        : 'Show in File Manager'
  // Open / Open in default app / Delete act on the whole selection when the
  // row is part of one; Show in Finder and Paste as citation stay single.
  const many = selectionCount > 1
  const template: MenuItemConstructorOptions[] = [
    { label: 'Open', click: () => handlers.onAction('open') },
    { label: 'Open in default app', click: () => handlers.onAction('openExternal') },
    { label: showLabel, click: () => handlers.onAction('reveal') }
  ]
  if (relPath !== RESEARCH_PAPERS_DIR) {
    template.push({
      label: many ? `Delete ${selectionCount} Items` : 'Delete',
      click: () => handlers.onAction('delete')
    })
  }
  if (kind === 'file' && relPath.toLowerCase().endsWith('.md')) {
    template.push(
      { type: 'separator' },
      { label: 'Paste as citation', click: () => handlers.onPasteCitation() }
    )
  }
  return template
}
