import { useState } from 'react'
import { ToastProvider } from './state/ToastContext'
import { VaultProvider, useVault } from './state/VaultContext'
import { Modal } from './components/ui/Modal'
import { SettingsScreen } from './components/settings/SettingsScreen'
import { SetupScreen } from './components/setup/SetupScreen'
import { WorkspaceScreen } from './components/workspace/WorkspaceScreen'

function Shell(): React.JSX.Element {
  const { ready, active } = useVault()
  const [manageMode, setManageMode] = useState(false)
  // Settings opened from the vault manager, which has no sidebar to keep
  // showing: the same content, in a modal over it.
  const [setupSettings, setSetupSettings] = useState(false)

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-surface text-sm text-ink-soft">
        Loading…
      </div>
    )
  }

  // The workspace shows the settings page itself, in its main area.
  if (active && !manageMode) {
    return <WorkspaceScreen onManage={() => setManageMode(true)} />
  }

  return (
    <>
      <SetupScreen
        hasActive={active !== null}
        onWorkspace={() => setManageMode(false)}
        onOpenSettings={() => setSetupSettings(true)}
      />
      {setupSettings && (
        <Modal title="Settings" onClose={() => setSetupSettings(false)} width="max-w-3xl">
          <div className="h-72">
            <SettingsScreen />
          </div>
        </Modal>
      )}
    </>
  )
}

export default function App(): React.JSX.Element {
  return (
    <ToastProvider>
      <VaultProvider>
        <Shell />
      </VaultProvider>
    </ToastProvider>
  )
}
