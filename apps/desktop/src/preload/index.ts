import { DESKTOP_API, type DesktopApi } from '@agent-im/protocol'
import { contextBridge, ipcRenderer } from 'electron'

const api: DesktopApi = {
  api: DESKTOP_API,
  platform: process.platform,
  scan: () => ipcRenderer.invoke('bridge:scan'),
  list: () => ipcRenderer.invoke('bridge:list'),
  connect: (input) => ipcRenderer.invoke('bridge:connect', input),
  setEnabled: (input) => ipcRenderer.invoke('bridge:setEnabled', input),
  wakers: () => ipcRenderer.invoke('bridge:wakers'),
  waker: () => ipcRenderer.invoke('bridge:waker'),
  allowWaker: (input) => ipcRenderer.invoke('bridge:allowWaker', input),
  setWaker: (input) => ipcRenderer.invoke('bridge:setWaker', input),
  removeWaker: () => ipcRenderer.invoke('bridge:removeWaker'),
  testWaker: (input) => ipcRenderer.invoke('bridge:testWaker', input),
  openSite: (input) => ipcRenderer.invoke('bridge:openSite', input),
  signOutSite: (input) => ipcRenderer.invoke('bridge:signOutSite', input),
  setTheme: (theme) => ipcRenderer.invoke('bridge:setTheme', theme),
  onChange(fn) {
    const listener = () => fn()
    ipcRenderer.on('bridge:change', listener)
    return () => ipcRenderer.off('bridge:change', listener)
  },
  update: () => ipcRenderer.invoke('bridge:update'),
  installUpdate: () => ipcRenderer.invoke('bridge:installUpdate'),
  onUpdate(fn) {
    const listener = () => fn()
    ipcRenderer.on('update:change', listener)
    return () => ipcRenderer.off('update:change', listener)
  },
}
contextBridge.exposeInMainWorld('agentIM', api)
