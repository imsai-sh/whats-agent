import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { html } from 'hono/html'
import type { App } from './app.ts'

/**
 * 微信用户反馈群。二维码 7 天就失效，所以不写进代码和客户端，放在下载目录里：
 * group.png 和 group.json，由 deploy/aliyun.mjs group 更新。没放或者过期了，各端就不显示入口。
 */
export interface Group {
  /** 二维码在这天之前有效，如 2026-12-31。按北京时间算 */
  expires: string
}

export async function currentGroup(app: App): Promise<Group | undefined> {
  const text = await readFile(join(app.config.downloadsDir, 'group.json'), 'utf8').catch(() => undefined)
  if (!text) return
  const { expires } = JSON.parse(text) as Group
  return Date.now() < Date.parse(`${expires}T00:00:00+08:00`) ? { expires } : undefined
}

export const groupImage = (app: App) => readFile(join(app.config.downloadsDir, 'group.png'))

/** 地址里带上日期，换了码就不会看到浏览器缓存的旧图 */
const image = ({ expires }: Group) => html`<img src="/download/group.png?${expires}" width="168" height="168" alt="微信用户反馈群二维码" />`

const until = ({ expires }: Group) => {
  const [, month, day] = expires.split('-').map(Number)
  return `${month} 月 ${day} 日前有效`
}

/** 官网首页底部的一块 */
export const groupSection = (group: Group) => html`<section class="group" id="group">
        <div class="tile">
          <div><h3>用着不顺手？进群直说。</h3><p>微信扫码，加入用户反馈群。遇到问题、想要什么功能，直接告诉我们。</p><small>二维码 ${until(group)}，过期会换新的。</small></div>
          ${image(group)}
        </div>
      </section>`

/** 「帮助与支持」页里的一段 */
export const groupHelp = (group: Group) => html`<h2>微信用户反馈群</h2>
  <p>用微信扫码进群，遇到问题、想要什么功能，都可以直接说。二维码 ${until(group)}。</p>
  <p>${image(group)}</p>`
