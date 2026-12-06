/** Renderer-side bridge to the Electron preload API (`window.desktop`). */

export interface DesktopBridge {
  isElectron: boolean
  platform: string
  pickFolder: () => Promise<string | null>
  openFolder: (folderPath: string) => Promise<void>
  openExternal: (url: string) => Promise<void>
  restartBackend: () => Promise<{ ok: boolean }>
}

declare global {
  interface Window {
    desktop?: DesktopBridge
  }
}

export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null
  return window.desktop?.isElectron ? window.desktop : null
}

export function isElectronApp(): boolean {
  return Boolean(getDesktopBridge())
}
