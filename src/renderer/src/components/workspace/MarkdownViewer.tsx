import { useCallback, useEffect, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { markdownComponents, remarkDataTypes } from './markdown/registry'
import { setMarkdownHost } from './markdown/host'

interface MarkdownViewerProps {
  vaultId: string
  relPath: string
}

interface LoadState {
  relPath: string
  content?: string
  error?: string
}

/**
 * Read-only Markdown viewer: loads the file bytes over IPC, decodes UTF-8 and
 * renders GitHub-flavored Markdown in a centered reading column.
 *
 * Custom syntax (“data types”, e.g. Obsidian callouts) is pluggable — see
 * `markdown/dataTypes/` and `markdown/registry.tsx`. Data types may write
 * back to the file (e.g. the Q&A checkbox): this viewer registers a host
 * context (`markdown/host.ts`) and refreshes when they ask for it.
 */
export function MarkdownViewer({ vaultId, relPath }: MarkdownViewerProps): React.JSX.Element {
  const [state, setState] = useState<LoadState | null>(null)
  const [version, setVersion] = useState(0)
  const reload = useCallback((): void => setVersion((v) => v + 1), [])

  useEffect(() => {
    setMarkdownHost({ vaultId, relPath, reload })
    return () => setMarkdownHost(null)
  }, [vaultId, relPath, reload])

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const res = await window.api.vault.readFile({ id: vaultId, relPath })
        if (cancelled) return
        if (!res.ok) {
          setState({ relPath, error: res.error.message })
          return
        }
        if (cancelled) return
        setState({ relPath, content: new TextDecoder('utf-8').decode(res.data) })
      } catch (err) {
        if (cancelled) return
        setState({ relPath, error: err instanceof Error ? err.message : String(err) })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [vaultId, relPath, version])

  // Only show state that belongs to the file currently open — switching
  // files goes back to the loading state until the new content arrives.
  const current = state !== null && state.relPath === relPath ? state : null

  if (current === null) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-ink-soft">Loading…</div>
    )
  }

  if (current.error !== undefined) {
    return (
      <div className="flex h-full items-center justify-center px-8 text-sm text-danger">
        {current.error}
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-3xl px-8 py-10">
        <article className="md-body">
          <Markdown remarkPlugins={[remarkGfm, remarkDataTypes]} components={markdownComponents}>
            {current.content ?? ''}
          </Markdown>
        </article>
      </div>
    </div>
  )
}
