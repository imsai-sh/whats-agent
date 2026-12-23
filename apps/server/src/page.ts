import { html, raw } from 'hono/html'
import { LOGO, REPO } from '@agent-im/protocol'
import type { UserRow } from './db.ts'

/** 几个简单页面共用的外壳：登录、授权、邀请、下载。官网首页在 apps/web/site.html */

export interface WebEnv {
  Variables: { user: UserRow | undefined }
}

type Html = ReturnType<typeof html>

export function page(opts: { title: string; user?: UserRow | undefined }, content: Html): Html {
  const { title, user } = opts
  return html`<!doctype html>
    <html lang="zh-CN">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Agent IM</title>
        <link rel="icon" href="/icon.svg?v=4" type="image/svg+xml" />
        <style>${raw(CSS)}</style>
      </head>
      <body>
        <header>
          <a class="logo" href="/">${LOGO_ICON}Agent IM</a>
          ${user
            ? html`<form method="post" action="/logout" class="row" style="flex:none;gap:14px;white-space:nowrap">
                <a href="/app/">进入聊天</a>
                <span title="@${user.username}">${user.display_name}</span>
                <button class="ghost">退出</button>
              </form>`
            : html`<span class="row" style="flex:none;gap:18px;white-space:nowrap">
                ${title === '登录' ? html`<a href="/">返回首页</a>` : html`<a class="btn small" href="/login">登录</a>`}
              </span>`}
        </header>
        <main>${content}</main>
        <footer><a href="/support">帮助与支持</a> · <a href="/terms">使用条款</a> · <a href="/privacy">隐私政策</a> · <a href="${REPO}" target="_blank" rel="noopener">开源代码</a></footer>
      </body>
    </html>`
}

export const LOGO_ICON = raw(`<svg viewBox="${LOGO.viewBox}" width="20" height="20" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${LOGO.path}"/></svg>`)

/** 浏览器标签上的图标，跟随系统深浅。浏览器会缓存一天，改了图形要把各处 /icon.svg?v= 后面的数字加一 */
export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${LOGO.viewBox}"><style>path{fill:#1c1c1f}@media(prefers-color-scheme:dark){path{fill:#f2f2f4}}</style><path fill-rule="evenodd" d="${LOGO.path}"/></svg>`

/** 和官网、网页聊天同一套颜色，见 apps/web/src/site/site.css */
const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#f7f7f8,#111113);--card:light-dark(#fff,#1a1a1d);--sunken:light-dark(#f4f4f6,#161618);--field:light-dark(#0000000d,#ffffff12);--fg:light-dark(#1b1b1e,#ececef);--muted:light-dark(#6b6b73,#9a9aa2);--line:light-dark(#00000014,#ffffff17);--ink:light-dark(#1c1c1f,#f2f2f4);--on-ink:light-dark(#fff,#131316);--danger:light-dark(#c5323a,#ee7f7f)}
*{box-sizing:border-box}body{margin:0;font:15px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;justify-content:space-between;min-height:60px;padding:0 max(24px,calc(50vw - 580px));font-size:14px}
header a{color:inherit;text-decoration:none}header .row a{min-width:0;overflow:hidden;text-overflow:ellipsis;max-width:24vw}
.logo{display:flex;align-items:center;gap:9px;font-weight:600;white-space:nowrap}
main{max-width:860px;margin:32px auto;padding:0 20px}
.card{background:var(--card);border-radius:16px;padding:26px;margin-bottom:20px;box-shadow:0 0 0 .5px light-dark(#0000001f,#ffffff1f),0 1px 4px light-dark(#0000000d,#0000004d)}
h1{font-size:24px;letter-spacing:-.01em;margin:0 0 8px}h2{font-size:18px;margin:0 0 14px}h1,h2,b,strong{font-weight:600}p.muted,.muted{color:var(--muted)}
label{display:block;margin:12px 0 6px;font-size:13px;color:var(--muted)}
input,select,textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font:inherit;color:inherit;background:light-dark(#fff,#0000002e);outline:none;transition:border-color .12s,box-shadow .12s}
input:focus,select:focus,textarea:focus{border-color:light-dark(#00000059,#ffffff59);box-shadow:0 0 0 3px var(--field)}
textarea{min-height:120px;resize:vertical}
button,.btn{display:inline-block;padding:9px 18px;border:0;border-radius:10px;background:var(--ink);color:var(--on-ink);font:inherit;font-weight:500;cursor:pointer;text-decoration:none;transition:opacity .12s}
button:hover,.btn:hover{opacity:.86}
button.ghost{background:var(--field);color:var(--fg)}
:focus-visible{outline:2px solid light-dark(#2d5cc0a6,#afc3eea6);outline-offset:2px}input:focus-visible,select:focus-visible,textarea:focus-visible{outline:none}
.row{display:flex;gap:12px;align-items:center}.row>*{flex:1}header .row>*{flex:none}
header button.ghost{padding:5px 12px;border-radius:8px}
.nowrap{white-space:nowrap}input[type=radio]{accent-color:var(--ink)}
.err{padding:10px 14px;border-radius:10px;margin-bottom:12px;background:light-dark(#c5323a14,#ee7f7f1f);color:var(--danger)}
main a:not(.btn){color:inherit;text-underline-offset:3px;text-decoration-color:var(--muted)}
.login-card p{color:var(--muted)}.login-card p b{color:var(--fg)}
.btn.small{padding:6px 17px;border-radius:99px;color:var(--on-ink)}.btn.big{padding:13px 28px;border-radius:99px;font-size:16px;margin:14px 0 6px}
.center{text-align:center}.intro{max-width:600px;margin:7vh auto 56px;text-align:center}
.intro h1{font-size:clamp(32px,5vw,48px);line-height:1.2;letter-spacing:-.03em;margin-bottom:14px}.intro p{font-size:17px;text-wrap:balance;color:var(--muted)}.intro small{display:block;margin-top:8px;font-size:14px;color:var(--muted)}
.app-icon{display:grid;place-items:center;width:116px;height:116px;margin:0 auto 30px;border-radius:27px;color:#fff;background:linear-gradient(#303135,#0e0e10);box-shadow:0 0 0 .5px var(--line),0 14px 40px light-dark(#00000033,#00000066)}.app-icon svg{width:60%;height:60%}
.files{padding:8px 26px;border-radius:24px}main .files a{display:flex;align-items:center;gap:20px;padding:17px 0;border-bottom:1px solid var(--line);text-decoration:none}
.files a b{flex:1;font-weight:500}.files a span{color:var(--muted);font-variant-numeric:tabular-nums}.files a i{font-style:normal;padding:5px 16px;border-radius:99px;background:var(--field);font-size:14px}.files a:hover i{background:var(--ink);color:var(--on-ink)}
summary{padding:15px 0;font-size:14px;color:var(--muted);cursor:pointer}details p{margin:0 0 14px;font-size:13px}details b{font-weight:500}code{word-break:break-all;color:var(--muted)}
.notes{display:grid;grid-template-columns:1fr 1fr;gap:40px;margin:44px 6px}.notes h2{margin:0 0 6px}.notes p{margin:0;color:var(--muted)}
.login-card{max-width:400px;margin:9vh auto;padding:30px}
.login-card a{font-size:14px;color:var(--muted);text-decoration:none}.login-card a:hover{color:var(--fg)}
.login-card input{font-size:16px}
.login-card small{display:block;color:var(--muted);margin-top:20px;line-height:1.7}
pre{white-space:pre-wrap;background:var(--sunken);padding:14px;border-radius:10px;font-size:14px}
.provider{display:flex;align-items:center;justify-content:center;gap:10px;padding:11px;border-radius:10px;font-weight:500;transition:opacity .12s,background .12s}
.login-card a.provider{font-size:15px}.login-card a.google{color:var(--fg);background:light-dark(#fff,#131314);box-shadow:inset 0 0 0 1px light-dark(#0000002e,#ffffff3d)}.google:hover{background:light-dark(#f4f4f6,#232326)}
.login-card a.apple{color:var(--on-ink);background:var(--ink)}.apple:hover{opacity:.86}.provider+.provider{margin-top:10px}
.by-email{text-align:center;margin:18px 0 -6px}.login-card .by-email a{font-size:13px}
.doc{padding:32px 40px}.doc h2{margin:28px 0 8px}.doc p,.doc ul{margin:0 0 10px}.doc ul{padding-left:20px}.doc li{margin:6px 0}
footer{text-align:center;padding:0 20px 28px;font-size:13px}footer a{color:var(--muted);text-decoration:none}
@media(max-width:710px){
 header{padding:0 14px}header .row{font-size:13px;gap:9px!important}
 main{margin:18px auto;padding:0 14px}.card{padding:20px;overflow-wrap:anywhere}
 .files{padding:4px 20px}.notes{grid-template-columns:1fr;gap:24px}.intro{margin:32px auto 40px}
 .login-card{margin-top:32px}
 main .card{overflow-x:auto}main form.row{flex-wrap:wrap}main form.row input,main form.row select{flex:1 1 150px;min-width:0}
 main form.row button{white-space:nowrap}
}
`
