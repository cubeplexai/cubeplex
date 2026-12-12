import { contextBridge, ipcRenderer } from 'electron'
import type { AuthState, CubeplexDesktopBridge, DesktopSettings } from '../shared/types'

const bridge: CubeplexDesktopBridge = {
  profiles: {
    list: () => ipcRenderer.invoke('cubeplex:profiles:list'),
    add: (url: string, label?: string) => ipcRenderer.invoke('cubeplex:profiles:add', url, label),
    switchActive: (profileId: string) => ipcRenderer.invoke('cubeplex:profiles:switch', profileId),
    remove: (profileId: string) => ipcRenderer.invoke('cubeplex:profiles:remove', profileId),
  },
  auth: {
    getState: () => ipcRenderer.invoke('cubeplex:auth:get-state'),
    startLogin: (profileId: string) => ipcRenderer.invoke('cubeplex:auth:start-login', profileId),
    getAccessToken: (profileId?: string) =>
      ipcRenderer.invoke('cubeplex:auth:get-access-token', profileId),
    refreshAccessToken: (profileId?: string) =>
      ipcRenderer.invoke('cubeplex:auth:refresh', profileId),
    logout: (profileId?: string) => ipcRenderer.invoke('cubeplex:auth:logout', profileId),
    onAuthChanged: (cb: (state: AuthState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: AuthState) => cb(state)
      ipcRenderer.on('cubeplex:auth-changed', listener)
      return () => {
        ipcRenderer.removeListener('cubeplex:auth-changed', listener)
      }
    },
  },
  settings: {
    get: () => ipcRenderer.invoke('cubeplex:settings:get'),
    update: (patch: Partial<DesktopSettings>) =>
      ipcRenderer.invoke('cubeplex:settings:update', patch),
  },
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke('cubeplex:shell:open-external', url),
    revealInFileManager: (targetPath: string) =>
      ipcRenderer.invoke('cubeplex:shell:reveal-in-file-manager', targetPath),
  },
  platform: process.platform === 'win32' ? 'windows' : 'macos',
  appVersion: '0.11.0',
}

contextBridge.exposeInMainWorld('cubeplexDesktop', bridge)
