import { LOGO } from '@agent-im/protocol'

/** 连上服务器之前显示的本地页面。底色和网页的侧栏一样 */
export function statusPage(host: string, offline: boolean) {
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WhatsAgent</title>
<style>
:root{color-scheme:light dark}
body{margin:0;height:100vh;background:light-dark(#f7f7f8d1,#17171af2);display:grid;place-content:center;justify-items:center;gap:8px;font:13.5px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif;color:light-dark(#6b6b73,#9a9aa2);-webkit-app-region:drag;user-select:none}
svg{color:light-dark(#1c1c1f,#f2f2f4);margin-bottom:8px}
b{font-size:16px;font-weight:600;color:light-dark(#1b1b1e,#ececef)}
p{margin:0;animation:in .3s 1s backwards}@keyframes in{from{opacity:0}}
</style><svg viewBox="${LOGO.viewBox}" width="56" height="56"><path fill="currentColor" fill-rule="evenodd" d="${LOGO.path}"/></svg><b>${offline ? '连不上服务器' : 'WhatsAgent'}</b><p>${offline ? `正在重试 ${host}，恢复后会自动打开` : '正在连接…'}</p></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}
