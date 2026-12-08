import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { FileMenuAction, ResearchDeckApi, TreeChange } from '@shared/types'

// Custom APIs for renderer
const api: ResearchDeckApi = {
  app: {
    getSettings: () => ipcRenderer.invoke('app:getSettings'),
    setTheme: (payload) => ipcRenderer.invoke('app:setTheme', payload),
    getDefaultVaultParent: () => ipcRenderer.invoke('app:getDefaultVaultParent'),
    openExternal: (payload) => ipcRenderer.invoke('app:openExternal', payload),
    setPdfCitation: (payload) => ipcRenderer.invoke('app:setPdfCitation', payload),
    readClipboard: () => ipcRenderer.invoke('app:readClipboard'),
    showFileMenu: (payload) => ipcRenderer.invoke('app:showFileMenu', payload),
    onFileAction: (callback) => {
      const listener = (_event, payload: FileMenuAction): void => {
        callback(payload)
      }
      ipcRenderer.on('app:fileAction', listener)
      return () => ipcRenderer.removeListener('app:fileAction', listener)
    },
    setCitationPasteTarget: (payload) => ipcRenderer.invoke('app:setCitationPasteTarget', payload),
    onPasteCitation: (callback) => {
      const listener = (_event, payload: { relPath: string; atCaret: boolean }): void =>
        callback(payload)
      ipcRenderer.on('app:pasteCitation', listener)
      return () => ipcRenderer.removeListener('app:pasteCitation', listener)
    }
  },
  dialog: {
    pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory')
  },
  vault: {
    list: () => ipcRenderer.invoke('vault:list'),
    createExisting: (payload) => ipcRenderer.invoke('vault:createExisting', payload),
    createNew: (payload) => ipcRenderer.invoke('vault:createNew', payload),
    open: (payload) => ipcRenderer.invoke('vault:open', payload),
    rename: (payload) => ipcRenderer.invoke('vault:rename', payload),
    remove: (payload) => ipcRenderer.invoke('vault:remove', payload),
    relink: (payload) => ipcRenderer.invoke('vault:relink', payload),
    revealInFileManager: (payload) => ipcRenderer.invoke('vault:revealInFileManager', payload),
    saveSession: (payload) => ipcRenderer.invoke('vault:saveSession', payload),
    readTree: (payload) => ipcRenderer.invoke('vault:readTree', payload),
    onTreeChanged: (callback) => {
      const listener = (_event, change: TreeChange): void => callback(change)
      ipcRenderer.on('vault:treeChanged', listener)
      return () => ipcRenderer.removeListener('vault:treeChanged', listener)
    },
    move: (payload) => ipcRenderer.invoke('vault:move', payload),
    openPath: (payload) => ipcRenderer.invoke('vault:openPath', payload),
    trash: (payload) => ipcRenderer.invoke('vault:trash', payload),
    readFile: (payload) => ipcRenderer.invoke('vault:readFile', payload),
    writeFile: (payload) => ipcRenderer.invoke('vault:writeFile', payload),
    importFile: (payload) => ipcRenderer.invoke('vault:importFile', payload),
    referenceFile: (payload) => ipcRenderer.invoke('vault:referenceFile', payload),
    resolvePdfRef: (payload) => ipcRenderer.invoke('vault:resolvePdfRef', payload),
    resolveLink: (payload) => ipcRenderer.invoke('vault:resolveLink', payload),
    revealPath: (payload) => ipcRenderer.invoke('vault:revealPath', payload)
  }
}

// Resolves an OS-dropped File object to its absolute path (Electron-only API;
// File.path no longer exists in recent Electron versions).
const fileBridge = {
  getPathForFile: (file: File): string => webUtils.getPathForFile(file)
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
    contextBridge.exposeInMainWorld('fileBridge', fileBridge)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
  // @ts-ignore (define in dts)
  window.fileBridge = fileBridge
}
