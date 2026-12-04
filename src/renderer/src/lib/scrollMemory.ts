/** A tab's remembered reading position. `ratio` is the scroll offset as a
 * fraction of the scroll height (the PDF viewer's convention for keeping the
 * reading position across zoom), so it survives relayouts — a PDF's pages are
 * unsized placeholders until rendered. `tag` names what the tab showed when it
 * was saved (a PDF's citation target), so a new target still jumps instead of
 * restoring. */
export interface RememberedScroll {
  ratio: number
  tag: string
}

// In memory only, and only for as long as each tab lives: a restart, a file
// opened anew and a replaced preview tab all start from the top (see
// `forgetScroll` and `pruneScrollMemory`).
const positions = new Map<string, RememberedScroll>()

export function rememberScroll(tabId: string, ratio: number, tag: string): void {
  positions.set(tabId, { ratio, tag })
}

export function recallScroll(tabId: string): RememberedScroll | undefined {
  return positions.get(tabId)
}

/** A closed tab's position is dropped: opening the file again starts from the
 * top. */
export function forgetScroll(tabId: string): void {
  positions.delete(tabId)
}

/** Drops the positions of tabs that are gone without being closed (a preview
 * tab replaced by the next previewed file). */
export function pruneScrollMemory(liveTabIds: ReadonlySet<string>): void {
  for (const tabId of positions.keys()) {
    if (!liveTabIds.has(tabId)) positions.delete(tabId)
  }
}
