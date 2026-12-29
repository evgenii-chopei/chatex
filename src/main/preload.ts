import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('chatex', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('call', method, args),
  onChange: (fn: () => void) => ipcRenderer.on('change', fn),
})
