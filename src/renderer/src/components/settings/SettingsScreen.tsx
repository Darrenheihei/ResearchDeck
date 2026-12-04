import { useState } from 'react'
import type { ComponentType } from 'react'
import type { Theme } from '@shared/types'
import { useVault } from '../../state/VaultContext'
import { btnIcon } from '../../lib/ui'
import { ChevronLeftIcon, MoonIcon, PaletteIcon, SunIcon } from '../icons'

type IconComponent = ComponentType<{ className?: string }>

type SettingsSection = 'appearance'

interface SectionDef {
  id: SettingsSection
  label: string
  icon: IconComponent
}

/** The left-hand navigation. The first entry is what the page opens on. */
const SECTIONS: SectionDef[] = [{ id: 'appearance', label: 'Appearance', icon: PaletteIcon }]

const THEME_OPTIONS: { id: Theme; label: string; icon: IconComponent }[] = [
  { id: 'light', label: 'Light', icon: SunIcon },
  { id: 'dark', label: 'Dark', icon: MoonIcon }
]

interface SettingsScreenProps {
  onBack(): void
}

export function SettingsScreen({ onBack }: SettingsScreenProps): React.JSX.Element {
  const { theme, setTheme } = useVault()
  const [section, setSection] = useState<SettingsSection>(SECTIONS[0].id)
  const isMac = window.electron.process.platform === 'darwin'

  return (
    <div className="flex h-screen flex-col bg-surface text-ink">
      {/* Title bar: empty on the left for the macOS window controls. */}
      <header
        className={`drag-region flex h-9 shrink-0 items-center gap-1 border-b border-line bg-surface-raised pr-3 ${
          isMac ? 'pl-24' : 'pl-2'
        }`}
      >
        <button type="button" className={`${btnIcon} no-drag`} onClick={onBack} title="Back">
          <ChevronLeftIcon className="h-4 w-4" />
        </button>
        <h1 className="text-sm font-semibold">Settings</h1>
      </header>

      <div className="selectable flex min-h-0 flex-1">
        <nav
          className="w-56 shrink-0 border-r border-line bg-surface-raised p-2"
          aria-label="Settings sections"
        >
          {SECTIONS.map(({ id, label, icon: Icon }) => {
            const active = id === section
            return (
              <button
                key={id}
                type="button"
                onClick={() => setSection(id)}
                aria-current={active ? 'page' : undefined}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                  active
                    ? 'bg-accent-soft font-medium text-accent'
                    : 'text-ink-soft hover:bg-surface hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {label}
              </button>
            )
          })}
        </nav>

        <main className="min-w-0 flex-1 overflow-auto p-8">
          {section === 'appearance' && <AppearancePanel theme={theme} onTheme={setTheme} />}
        </main>
      </div>
    </div>
  )
}

function AppearancePanel({
  theme,
  onTheme
}: {
  theme: Theme
  onTheme(theme: Theme): void
}): React.JSX.Element {
  return (
    <div className="max-w-xl">
      <h2 className="text-lg font-semibold">Appearance</h2>
      <p className="mt-1 text-sm text-ink-soft">How ResearchDeck looks.</p>

      <div className="mt-6 flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">Theme</div>
          <div className="mt-0.5 text-xs text-ink-soft">
            Applies to the whole app and is remembered.
          </div>
        </div>
        <div
          className="flex shrink-0 rounded-lg border border-line bg-surface-raised p-0.5"
          role="group"
          aria-label="Theme"
        >
          {THEME_OPTIONS.map(({ id, label, icon: Icon }) => {
            const active = id === theme
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => onTheme(id)}
                className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                  active ? 'bg-surface text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4" />
                {label}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
