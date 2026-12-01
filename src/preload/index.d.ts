import type { ElectronAPI } from '@electron-toolkit/preload'
import type { ResearchDeckApi } from '@shared/types'

declare global {
  interface Window {
    electron: ElectronAPI
    api: ResearchDeckApi
    fileBridge: {
      /** Electron-only: absolute path of an OS File object. */
      getPathForFile(file: File): string
    }
  }
}
