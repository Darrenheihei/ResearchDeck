import type { ImportMode } from '@shared/types'
import { Modal } from '../../ui/Modal'

interface ImportModeDialogProps {
  fileName: string
  /** The choice; `null` when dismissed (Esc, backdrop, ×). */
  onChoose(mode: ImportMode | null): void
}

const OPTIONS: Array<{ mode: ImportMode; label: string; description: string }> = [
  {
    mode: 'copy',
    label: 'Copy',
    description:
      'Keep the original where it is; store a copy in the vault (the note’s assets folder, or attachments).'
  },
  {
    mode: 'move',
    label: 'Move',
    description: 'Move the file into the vault; it leaves its current location.'
  },
  {
    mode: 'reference',
    label: 'Reference',
    description: 'Leave the file where it is and link to it. The embed breaks if the file moves.'
  }
]

/** How a note keeps a file brought in from outside the vault. */
export function ImportModeDialog({ fileName, onChoose }: ImportModeDialogProps): React.JSX.Element {
  return (
    <Modal title={`Add “${fileName}”`} onClose={() => onChoose(null)} width="max-w-lg">
      <p className="text-sm text-ink-soft">How should this note keep the file?</p>
      <div className="mt-4 flex flex-col gap-2">
        {OPTIONS.map(({ mode, label, description }) => (
          <button
            key={mode}
            type="button"
            onClick={() => onChoose(mode)}
            className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:bg-surface-raised focus-visible:border-accent focus-visible:outline-none"
          >
            <div className="text-sm font-medium text-ink">{label}</div>
            <div className="mt-0.5 text-xs leading-5 text-ink-soft">{description}</div>
          </button>
        ))}
      </div>
    </Modal>
  )
}
