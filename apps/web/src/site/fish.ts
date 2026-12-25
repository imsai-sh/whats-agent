/**
 * Fish Pocket 卡片上的两台手机：前面是 Bot 群聊，后面是连接器。
 * 照着 App 画，内容在 story.ts，样式在 site.css。
 * Bot 的形象按 App 里的原样画；风景是画的插图，不是照片。
 */
import { icon, STATUS } from './parts.ts'
import { FISH_CONNECTORS, FISH_ROOM } from './story.ts'

// ---------- Bot 的形象，都在 100×100 的格子里 ----------

interface Eyes { y: number; gap: number; width: number; height: number }

const mate = (color: string, body: string, { y, gap, width, height }: Eyes, patches = '') =>
  `<svg class="mate" viewBox="0 0 100 100"><g fill="${color}">${body}</g>${patches}${[50 - gap / 2, 50 + gap / 2]
    .map((x) => `<ellipse cx="${x}" cy="${y}" rx="${width / 2}" ry="${height / 2}" fill="#fff" /><circle cx="${x}" cy="${y + 1.5}" r="${width * 0.33}" fill="#141414" />`).join('')}</svg>`

const BUNNY = mate('#10b981', '<circle cx="50" cy="62" r="30" /><rect x="27" y="4" width="16" height="46" rx="8" transform="rotate(-9 35 50)" /><rect x="57" y="4" width="16" height="46" rx="8" transform="rotate(9 65 50)" />', { y: 63, gap: 22, width: 10.5, height: 18 })
const KITTY = mate('#ff6b1a', '<ellipse cx="50" cy="60" rx="39" ry="30" /><path d="M18 50 22 16 44 38ZM82 50 78 16 56 38Z" stroke="#ff6b1a" stroke-width="8" stroke-linejoin="round" />', { y: 61, gap: 26, width: 11.5, height: 20 })
const FISH = '<img class="mate" src="./src/assets/fish-pocket/icon.webp" alt="" />'

// ---------- 插图 ----------

const picture = (width: number, height: number, body: string) =>
  `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid slice">${body}</svg>`
const fade = (id: string, ...stops: string[]) =>
  `<linearGradient id="${id}" x2="0" y2="1">${stops.map((color, i) => `<stop offset="${i / (stops.length - 1)}" stop-color="${color}" />`).join('')}</linearGradient>`

/** 一座塔：从下往上一层比一层窄，每层一道翘檐 */
const pagoda = (x: number, foot: number, color: string) => {
  const floors = [0, 1, 2, 3, 4].map((i) => {
    const half = 6.4 - i * 0.8
    const y = foot - i * 6
    return `<path d="M${x - half} ${y}v-5h${half * 2}v5ZM${x - half - 3.4} ${y - 5.4}q2.6-.4 3.6-2.2h${half * 2 - 0.4}q1 1.8 3.6 2.2Z" />`
  })
  return `<g fill="${color}">${floors.join('')}<path d="M${x - 3.6} ${foot - 31}L${x} ${foot - 36.5}l3.6 5.5ZM${x - 0.5} ${foot - 42}h1v7h-1Z" /></g>`
}

/** 西湖日落：远山、塔、湖上的小船 */
const LAKE = picture(120, 104, `<defs>${fade('fp-sky', '#5b6fa8', '#c98aa0', '#f6b27c', '#fbd9a0')}${fade('fp-lake', '#f3b98a', '#b9839a', '#53608f')}</defs>
<path fill="url(#fp-sky)" d="M0 0h120v64H0z" /><circle cx="44" cy="47" r="8.5" fill="#fff1cf" /><circle cx="44" cy="47" r="15" fill="#fff1cf" opacity=".22" />
<path fill="#a87f9f" opacity=".75" d="M0 53q14-10 27-5t25 3q13-9 27-6t41-4v23H0z" /><path fill="#6f638f" d="M0 60q18-6 34-1t32-1q14-9 28-12t26 5v13H0z" />
${pagoda(94, 49, '#41406a')}<path fill="#4c4a77" d="M66 64q12-13 27-15t27 6v9z" />
<path fill="url(#fp-lake)" d="M0 63h120v41H0z" />
<g stroke="#ffe9c2" stroke-linecap="round" stroke-width="1.5"><path opacity=".9" d="M36 67h16" /><path opacity=".75" d="M39 71.500h13" /><path opacity=".6" d="M35 76h15" /><path opacity=".45" d="M40 81h10" /><path opacity=".3" d="M37 87h12" /></g>
<g stroke="#fff" stroke-linecap="round" opacity=".2"><path d="M8 72h12M80 70h20M98 78h14M12 92h18M66 95h22" /></g>
<path fill="#2f3158" d="M62 82q13 4 27 0-3 6-8 6H70q-5 0-8-6Z" /><path fill="#2f3158" d="M69 81.500v-5q6.500-4.500 13 0v5h-1.500v-4h-10v4Z" /><path stroke="#2f3158" stroke-width=".9" d="M88 70 93 90" />
<g fill="none" stroke="#39406b" stroke-linecap="round" stroke-width="1.100"><path d="M-2 4q16-2 24 4" stroke-width="2" /><path d="M4 4q-1 14 1 27M9 4q1 11 0 21M14 5q2 9 1 16M19 7q2 6 1 11" /></g>`)

/** 龙井的茶田：一垄一垄顺着山坡 */
const TEA = picture(80, 60, `<defs>${fade('fp-mist', '#cfe6e2', '#f3f4dc')}</defs><path fill="url(#fp-mist)" d="M0 0h80v60H0z" />
<path fill="#9cc7a9" d="M0 24q14-13 28-6t24-3 28 4v41H0z" /><path fill="#74ae7f" d="M0 31q22-9 42-2t38-5v36H0z" />
<path fill="#fbfaf4" d="M52 23h13v7H52z" /><path fill="#4b5560" d="M50 23.500 54 19h9l4 4.500Z" /><path fill="#4b5560" d="M57 26h3v4h-3z" />
<path fill="#4f9160" d="M0 38q26-8 46-1t34-5v28H0z" />
<g fill="none" stroke="#7fbf78" stroke-linecap="round" stroke-width="2.600"><path d="M-2 43q26-8 47-1t37-5" /><path d="M-2 49q26-8 47-1t37-5" stroke="#8fcb84" /><path d="M-2 55.500q26-8 47-1t37-5" /><path d="M-2 62q26-8 47-1t37-5" stroke="#8fcb84" /></g>`)

/** 灵隐寺：黄墙黑瓦，墙边几竿竹子 */
const TEMPLE = picture(80, 60, `<defs>${fade('fp-noon', '#a9cfe6', '#eaf2ea')}</defs><path fill="url(#fp-noon)" d="M0 0h80v60H0z" /><path fill="#7fae8c" d="M0 27q16-15 34-9t46-5v30H0z" />
<path fill="#e9b949" d="M0 34h80v18H0z" /><path fill="#454b55" d="M0 31h80v4H0z" />
<path fill="#e3ae3b" d="M26 25h28v27H26z" /><path fill="#3a404a" d="M19 25.500q6-1 8.500-6.500h25q2.500 5.500 8.500 6.500v2H19ZM30 19l2-4h16l2 4Z" />
<path fill="#7d3a2c" d="M33.500 52V39a6.500 6.500 0 0 1 13 0v13Z" /><path fill="#5d2a20" d="M39.600 33h.8v19h-.8z" /><path fill="#c9c6bb" d="M0 52h80v8H0z" /><path fill="#dedbd0" d="M31 52h18l5 8H26z" />
<g stroke="#4e8a57" stroke-linecap="round" stroke-width="1.400"><path d="M8 54V14M14 54V20M71 54V17" /></g><g fill="#5fa067"><path d="M8 18q7-4 10-1-5 3-10 1ZM8 26q-7-4-9 0 4 3 9 0ZM14 26q6-5 10-2-4 4-10 2ZM8 14q-5-5-8-2 3 4 8 2ZM71 21q-7-5-10-1 5 3 10 1ZM71 29q6-5 9-2v3q-5 2-9-1ZM71 17q5-5 9-3v3q-5 2-9 0Z" /></g>`)

// ---------- 聊天 ----------

const STATUS_BAR = `<div class="status"><b>09:41</b><i></i>${STATUS}</div>`
const asked = (text: string) => `<p class="asked">${text}</p>`
const told = (avatar: string, name: string, body: string) => `<div class="told">${avatar}<div><small>${name}</small>${body}</div></div>`
const yuan = (n: number) => n.toLocaleString('en-US')

const COST_COLORS = ['#ff9500', '#2f7df6', '#34c08a']

function costs(): string {
  const total = FISH_ROOM.costs.reduce((sum, [, cost]) => sum + cost, 0)
  let start = 0
  const arcs = FISH_ROOM.costs.map(([, cost], i) => {
    const share = (cost / total) * 100
    const arc = `<circle cx="50" cy="50" r="40" pathLength="100" stroke="${COST_COLORS[i]}" stroke-dasharray="${share - 1.5} ${101.5 - share}" stroke-dashoffset="${-start}" />`
    start += share
    return arc
  })
  const rows = FISH_ROOM.costs.map(([name, cost], i) => `<li><i style="background: ${COST_COLORS[i]}"></i>${name}<span>${yuan(cost)}</span></li>`)
  return `<p>算好了喵，还能留 ${yuan(FISH_ROOM.budget - total)} 元买伴手礼 🍵</p>
<div class="note"><b>两个人的花费</b><div class="costs"><svg viewBox="0 0 100 100"><g fill="none" stroke-width="15" transform="rotate(-90 50 50)">${arcs.join('')}</g><text x="50" y="53">${yuan(total)}</text><text x="50" y="66">元</text></svg><ul>${rows.join('')}</ul></div></div>`
}

const room = () => `<div class="screen">
  ${STATUS_BAR}
  <div class="pocket-head"><span class="round">${icon('back')}</span><span class="pocket-title"><span class="mates">${FISH}${BUNNY}</span><span><b>${FISH_ROOM.title}</b><small>3 个 Bot · 内容由 AI 生成</small></span></span><span class="round"><i></i><i></i><i></i></span></div>
  ${asked(FISH_ROOM.order)}
  ${told(BUNNY, '行程君', `<p>${FISH_ROOM.route}</p><div class="shots">${LAKE}${TEA}${TEMPLE}</div>`)}
  ${told(KITTY, '记账喵', costs())}
  ${told(FISH, '大肥鱼', `<p>${FISH_ROOM.done}</p>`)}
</div>`

// ---------- 连接器 ----------

/** 各家的标志和底色，和 App 里一样（Simple Icons，CC0），只用来说明连的是哪家 */
const BRANDS = {
  github: ['#181717', 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12'],
  notion: ['#000000', 'M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z'],
  linear: ['#5E6AD2', 'M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z'],
  todoist: ['#E44332', 'M21 0H3C1.35 0 0 1.35 0 3v3.858s3.854 2.24 4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.608 8.136-4.675.279-.161.58-.107.748-.01.164.097.606.348.84.48.232.134.221.502.013.622l-9.712 5.59c-.346.2-.69.204-1.048.002C3.478 10.907.998 9.463 0 8.882v2.02l4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.609 8.136-4.676.279-.16.58-.106.748-.008.164.096.606.347.84.48.232.133.221.5.013.62-.208.121-9.288 5.346-9.712 5.59-.346.2-.69.205-1.048.002C3.478 14.951.998 13.506 0 12.926v2.02l4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.609 8.136-4.676.279-.16.58-.106.748-.009.164.097.606.348.84.48.232.133.221.502.013.622l-9.712 5.59c-.346.199-.69.204-1.048.001C3.478 18.994.998 17.55 0 16.97V21c0 1.65 1.35 3 3 3h18c1.65 0 3-1.35 3-3V3c0-1.65-1.35-3-3-3z'],
  sentry: ['#362D59', 'M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z'],
  vercel: ['#000000', 'm12 1.608 12 20.784H0Z'],
}
const item = (tile: string, name: string, about: string, end: string) => `<div class="item">${tile}<span><b>${name}</b><small>${about}</small></span>${end}</div>`

function connectors(): string {
  const { kinds, groups } = FISH_CONNECTORS
  const lists = groups.map(({ title, rows }, i) => `<h4>${title}</h4><div class="list">${rows.map(([id, name, about]) =>
    item(`<svg class="logo-tile" viewBox="0 0 24 24" style="background: ${BRANDS[id][0]}"><path d="${BRANDS[id][1]}" /></svg>`, name, about, i ? icon('right') : `<em class="ok">${icon('check')}已连接</em>`)).join('')}</div>`)
  return `<div class="screen sheet">
  ${STATUS_BAR}
  <div class="pocket-head"><span class="round">${icon('back')}</span><b>连接器</b><span class="round"><i></i><i></i><i></i></span></div>
  <div class="pills">${kinds.map((name, i) => `<span${i ? '' : ' class="on"'}>${name}</span>`).join('')}</div>
  ${lists.join('\n  ')}
</div>`
}

export const fishPhones = () => `<div class="pair">
  <div class="pocket" role="img" aria-label="Bot 群聊：行程君发来杭州两天的路线和风景，记账喵把花费画成图，大肥鱼把行程记进日历">${room()}</div>
  <div class="pocket" role="img" aria-label="连接器：GitHub 和 Notion 已经连上，还能连 Linear、Todoist、Sentry、Vercel">${connectors()}</div>
</div>`
