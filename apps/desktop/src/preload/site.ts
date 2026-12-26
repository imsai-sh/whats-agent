import { contextBridge, ipcRenderer } from 'electron'

/** 网站窗口的顶栏用的。网站自己在另一个视图里，拿不到这些 */
contextBridge.exposeInMainWorld('site', {
  onBar: (fn: (bar: unknown) => void) => void ipcRenderer.on('site:bar', (_e, bar) => fn(bar)),
  do: (action: string) => ipcRenderer.send('site:do', action),
})
