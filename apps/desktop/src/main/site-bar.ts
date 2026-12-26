import type { DesktopVendor } from '@agent-im/protocol'
import dots from '../../../web/src/assets/vendors/dots.webp?inline'
import muse from '../../../web/src/assets/vendors/muse.webp?inline'

/** 网站窗口的顶栏：现在在哪个网站、登录好了没有、守护 Agent 正在做什么 */
export const BAR_HEIGHT = 52
export const ICONS: Partial<Record<DesktopVendor, string>> = { muse, dots }

export interface Bar {
  name: string
  icon: string
  host: string
  canGoBack: boolean
  status: 'out' | 'in' | 'working' | 'done' | 'failed'
  text: string
}

const svg = (d: string, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`

/** 颜色和网页版是同一套，见 apps/web/src/styles.css */
export function barPage() {
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
:root{color-scheme:light dark;--fg:light-dark(#1b1b1e,#ececef);--muted:light-dark(#6b6b73,#9a9aa2);--line:light-dark(#00000014,#ffffff17);--field:light-dark(#0000000d,#ffffff12);--ink:light-dark(#1c1c1f,#f2f2f4);--on-ink:light-dark(#fff,#131316);--ok:light-dark(#1d8450,#62c592);--danger:light-dark(#c5323a,#ee7f7f)}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden}body{background:light-dark(#f7f7f8d1,#17171af2)}
body{font:13px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:var(--fg);-webkit-font-smoothing:antialiased;user-select:none;cursor:default}
.bar{position:relative;height:${BAR_HEIGHT}px;padding:0 12px 0 82px;display:flex;align-items:center;gap:2px;-webkit-app-region:drag;box-shadow:inset 0 -.5px var(--line)}
button{font:inherit;color:inherit;border:0;background:none;padding:0;cursor:default;-webkit-app-region:no-drag;transition:background .12s,color .12s,opacity .12s}
button:focus-visible{outline:2px solid light-dark(#2d5cc0a6,#afc3eea6);outline-offset:1px}
.nav{width:30px;height:30px;border-radius:8px;display:grid;place-content:center;color:var(--muted)}
.nav:hover:not(:disabled){background:var(--field);color:var(--fg)}.nav:disabled{opacity:.3}
.who{display:flex;align-items:center;gap:9px;margin-left:8px;min-width:0;flex:none}
.who img{width:26px;height:26px;border-radius:26%;box-shadow:0 0 0 .5px light-dark(#00000030,#ffffff38)}
.who b{display:block;font-weight:600;font-size:13px;margin-bottom:4px}
.host{display:flex;align-items:center;gap:3px;color:var(--muted);font-size:11.5px;user-select:text}
.status{margin-left:auto;display:flex;align-items:center;gap:7px;min-width:0;padding:0 6px 0 24px;color:var(--muted)}
.status span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4}
.status svg{flex:none;display:none}
.in .ok,.done .ok{display:block;color:var(--ok)}.done .status span{color:var(--fg)}
.failed .bad{display:block}.failed .status{color:var(--danger)}
.working .status span{color:var(--fg)}.who2{color:var(--muted);flex:none;display:none}.working .who2{display:block}
.act{flex:none;margin-left:8px;height:28px;padding:0 13px;border-radius:7px;font-weight:500;background:var(--field);display:none}
.act:hover{background:light-dark(#00000017,#ffffff1f)}
.act.main{background:var(--ink);color:var(--on-ink)}.act.main:hover{opacity:.86}
.working .stop,.in .close{display:block}
.line{position:absolute;left:0;right:0;bottom:0;height:2px;overflow:hidden;display:none}.working .line{display:block}
.line::after{content:"";position:absolute;inset:0 auto 0 0;width:28%;border-radius:2px;background:var(--ink);animation:go 1.8s cubic-bezier(.45,0,.55,1) infinite}
@keyframes go{from{transform:translateX(-100%)}to{transform:translateX(460%)}}
@media (prefers-reduced-motion:reduce){.line::after{animation:none;width:100%}}
@media (max-width:760px){.who2{display:none!important}}
</style>
<div class="bar" id="bar">
<button class="nav" id="back" aria-label="后退" title="后退">${svg('M15 5l-7 7 7 7')}</button>
<button class="nav" id="reload" aria-label="重新载入" title="重新载入">${svg('M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6', 17)}</button>
<div class="who"><img id="icon" alt=""><div><b id="name"></b><div class="host">${svg('M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z', 11)}<span id="host"></span></div></div></div>
<div class="status" role="status"><svg class="ok" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><svg class="bad" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5v5.5M12 16.5h.01"/></svg><i class="who2" style="font-style:normal">Claude Code</i><span id="text"></span></div>
<button class="act stop" id="stop">停下</button><button class="act main close" id="close">完成</button>
<div class="line"></div>
</div>
<script>
const $=(id)=>document.getElementById(id)
for(const id of ['back','reload','stop','close'])$(id).onclick=()=>site.do(id)
site.onBar((b)=>{$('bar').className='bar '+b.status;$('name').textContent=b.name;$('host').textContent=b.host;$('text').textContent=b.text;$('text').title=b.text;$('back').disabled=!b.canGoBack||b.status==='working';$('reload').disabled=b.status==='working';if($('icon').src!==b.icon)$('icon').src=b.icon})
site.do('ready')
</script></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}
