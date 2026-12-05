import type { Result, Theme, VaultErrorCode, VaultSession } from '@shared/types'
import { parseFrontmatter } from '../components/workspace/markdown/frontmatter'

export class VaultApiError extends Error {
  constructor(
    public code: VaultErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'VaultApiError'
  }
}

async function unwrap<T>(call: Promise<Result<T>>): Promise<T> {
  const result = await call
  if (!result.ok) throw new VaultApiError(result.error.code, result.error.message)
  return result.data
}

export const vaultClient = {
  list: () => unwrap(window.api.vault.list()),
  open: (id: string) => unwrap(window.api.vault.open({ id })),
  createExisting: (path: string) => unwrap(window.api.vault.createExisting({ path })),
  createNew: (name: string, parentPath: string) =>
    unwrap(window.api.vault.createNew({ name, parentPath })),
  rename: (id: string, name: string) => unwrap(window.api.vault.rename({ id, name })),
  remove: (id: string, deleteFromDisk: boolean) =>
    unwrap(window.api.vault.remove({ id, deleteFromDisk })),
  relink: (id: string, newPath: string) => unwrap(window.api.vault.relink({ id, newPath })),
  reveal: (id: string) => unwrap(window.api.vault.revealInFileManager({ id })),
  saveSession: (id: string, session: VaultSession) =>
    window.api.vault.saveSession({ id, session }).catch(() => undefined),
  readTree: (id: string) => unwrap(window.api.vault.readTree({ id })),
  move: (id: string, from: string, to: string) => unwrap(window.api.vault.move({ id, from, to })),
  openPath: (id: string, relPath: string) => unwrap(window.api.vault.openPath({ id, relPath })),
  trash: (id: string, relPath: string) => unwrap(window.api.vault.trash({ id, relPath })),
  pickDirectory: () => window.api.dialog.pickDirectory(),
  getSettings: () => unwrap(window.api.app.getSettings()),
  setTheme: (theme: Theme) => unwrap(window.api.app.setTheme({ theme })),
  getDefaultVaultParent: () => unwrap(window.api.app.getDefaultVaultParent()),
  readClipboard: () => unwrap(window.api.app.readClipboard())
}

/**
 * A markdown note's body — everything after its frontmatter block — or null
 * when the file cannot be read.
 */
export async function readMarkdownBody(vaultId: string, relPath: string): Promise<string | null> {
  const res = await window.api.vault.readFile({ id: vaultId, relPath })
  if (!res.ok) return null
  return parseFrontmatter(new TextDecoder('utf-8').decode(res.data)).body
}

/**
 * Rewrite a markdown note's body, keeping its frontmatter block (re-read from
 * the file, so the caller never has to carry it). Resolves to false when the
 * file cannot be read or written.
 */
export async function updateBody(
  vaultId: string,
  relPath: string,
  newBody: string
): Promise<boolean> {
  const res = await window.api.vault.readFile({ id: vaultId, relPath })
  if (!res.ok) return false
  const lines = new TextDecoder('utf-8').decode(res.data).split('\n')
  let front: string[] = []
  if (lines[0]?.trim() === '---') {
    let close = -1
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') {
        close = i
        break
      }
    }
    if (close === -1) return false
    front = lines.slice(0, close + 1)
  }
  const out = [...front, ...newBody.split('\n')].join('\n')
  const write = await window.api.vault.writeFile({
    id: vaultId,
    relPath,
    data: new TextEncoder().encode(out)
  })
  return write.ok
}
