import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('desktop', {
  isElectron: true,
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke('desktop:pick-folder') as Promise<string | null>,
  openFolder: (folderPath: string) => ipcRenderer.invoke('desktop:open-folder', folderPath) as Promise<void>,
  openExternal: (url: string) => ipcRenderer.invoke('desktop:open-external', url) as Promise<void>,
  restartBackend: () => ipcRenderer.invoke('desktop:restart-backend') as Promise<{ ok: boolean; port: number }>,
})
