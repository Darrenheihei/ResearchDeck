import { useState } from 'react'
import { VaultProvider, useVault } from './state/VaultContext'
import { SettingsScreen } from './components/settings/SettingsScreen'
import { SetupScreen } from './components/setup/SetupScreen'
import { WorkspaceScreen } from './components/workspace/WorkspaceScreen'

function Shell(): React.JSX.Element {
  const { ready, active } = useVault()
  const [manageMode, setManageMode] = useState(false)
  // Layered over whichever screen is showing: Back returns there.
  const [settingsOpen, setSettingsOpen] = useState(false)

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-surface text-sm text-ink-soft">
        Loading…
      </div>
    )
  }

  if (settingsOpen) {
    return <SettingsScreen onBack={() => setSettingsOpen(false)} />
  }

  if (active && !manageMode) {
    return (
      <WorkspaceScreen
        onManage={() => setManageMode(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />
    )
  }

  return (
    <SetupScreen
      hasActive={active !== null}
      onWorkspace={() => setManageMode(false)}
      onOpenSettings={() => setSettingsOpen(true)}
    />
  )
}

export default function App(): React.JSX.Element {
  return (
    <VaultProvider>
      <Shell />
    </VaultProvider>
  )
}
