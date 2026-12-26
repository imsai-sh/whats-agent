import { app, Menu, type MenuItemConstructorOptions, type WebContents } from 'electron'

const line = { type: 'separator' } as const

/** 菜单栏。系统自带的几项默认是英文，这里都写上中文 */
export function setAppMenu(checkUpdate: () => void, sites: { label: string; open: () => void }[]) {
  const { name } = app
  const items: MenuItemConstructorOptions[] = [
    {
      label: name,
      submenu: [
        { role: 'about', label: `关于 ${name}` }, { label: '检查更新…', click: checkUpdate }, line,
        { role: 'hide', label: `隐藏 ${name}` }, { role: 'hideOthers', label: '隐藏其他' }, { role: 'unhide', label: '全部显示' }, line,
        { role: 'quit', label: `退出 ${name}` },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, line,
        { role: 'cut', label: '剪切' }, { role: 'copy', label: '拷贝' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '显示',
      submenu: [
        { role: 'reload', label: '重新载入' }, line,
        { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, line,
        { role: 'togglefullscreen', label: '进入或退出全屏幕' },
      ],
    },
    {
      label: '窗口',
      role: 'windowMenu',
      submenu: [{ role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' }, { role: 'close', label: '关闭窗口' }, line, ...sites.map(({ label, open }) => ({ label: `${label} 网页`, click: open })), line, { role: 'front', label: '前置全部窗口' }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(items))
}

/** 右键菜单：选中文字能拷贝，输入框里能粘贴。网页自己处理了的地方（会话列表）不会走到这里 */
export function contextMenu(web: WebContents) {
  web.on('context-menu', (_e, { isEditable, editFlags, selectionText }) => {
    const items: MenuItemConstructorOptions[] = isEditable
      ? [
          { role: 'cut', label: '剪切', enabled: editFlags.canCut },
          { role: 'copy', label: '拷贝', enabled: editFlags.canCopy },
          { role: 'paste', label: '粘贴', enabled: editFlags.canPaste }, line,
          { role: 'selectAll', label: '全选', enabled: editFlags.canSelectAll },
        ]
      : selectionText.trim() ? [{ role: 'copy', label: '拷贝' }] : []
    if (items.length) Menu.buildFromTemplate(items).popup()
  })
}
