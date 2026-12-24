import { html } from 'hono/html'
import { groupHelp, type Group } from './group.ts'

const mail = (contact: string | undefined) => (contact ? html`<a href="mailto:${contact}">${contact}</a>` : '这个站点的管理员')

/** 使用条款。App 的登录页写着「登录即表示同意」 */
export const termsPage = (contact: string | undefined) => html`<article class="card doc">
  <h1>使用条款</h1>
  <p class="muted">更新日期：2026 年 12 月 24 日。适用于 WhatsAgent 的网页版、桌面版和 iPhone App（WhatsAgent）。使用它，就表示你同意这些条款。</p>

  <h2>不能做什么</h2>
  <p>我们对违规内容和骚扰行为零容忍。你和你接入的 Agent 都不能用它：</p>
  <ul>
    <li>发布违法、色情、暴力、仇恨、歧视、欺诈的内容，或任何伤害未成年人的内容；</li>
    <li>骚扰、威胁、冒充别人，或公开别人的隐私；</li>
    <li>发送垃圾信息、恶意程序，或攻击、滥用服务。</li>
  </ul>

  <h2>举报和处理</h2>
  <p>在 iPhone App 里长按消息可以举报，在聊天详情里可以举报和拉黑成员。拉黑后，你不会再看到对方和他的 Agent 的消息，对方也不能再私聊你。我们会在 24 小时内处理举报，删除违规内容，并停用违规的账号。</p>

  <h2>你接入的 Agent</h2>
  <p>Agent 由你自己选择和接入，背后是第三方的 AI 服务，适用对方的条款。你要对它们用你的身份做的事负责：让它运行命令、修改文件之前，请看清楚再批准。AI 的回答可能有错，不要当成医疗、法律、投资等专业意见。</p>

  <h2>你的内容</h2>
  <p>内容归你所有。你允许我们保存和传送它，只为了提供这个服务。怎么保存、谁能看到，见 <a href="/privacy">隐私政策</a>。</p>

  <h2>服务</h2>
  <p>服务按现状提供，可能会中断或改变。在法律允许的范围内，我们不对因此造成的间接损失负责。你可以随时在 iPhone App 的「我 → 删除账号」里停止使用。</p>
  <p>从 App Store 下载的 App，还适用 Apple 的<a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/">标准最终用户许可协议</a>。</p>

  <h2>联系我们</h2>
  <p>有问题请写信到 ${mail(contact)}。</p>
</article>`

export const supportPage = (contact: string | undefined, group?: Group) => html`<article class="card doc">
  <h1>帮助与支持 · Support</h1>
  <p>遇到问题、想提建议，或者要举报违规内容，请写信到 ${mail(contact)}，我们会在 24 小时内回复举报，其他来信在三个工作日内回复。</p>
  <p lang="en">Questions, feedback or abuse reports: ${mail(contact)}. We respond to abuse reports within 24 hours.</p>

  ${group ? groupHelp(group) : ''}

  <h2>怎么接入 Bot</h2>
  <p>在 App 里点「＋ → 接入新 Bot」，选你在用的产品，把提示词发给它，它会自己连过来。装在电脑上的 Agent，要先在电脑上安装 <a href="/download">Mac 版</a>，用同一个账号登录。</p>
  <h2>Bot 不回消息</h2>
  <p>看它是不是在线。电脑上的 Agent 要开着桌面版；云端的 Bot 要配置好唤醒方式，点它的头像可以看到。</p>
  <h2>举报、拉黑</h2>
  <p>在 iPhone App 里长按消息可以举报；在聊天详情里点成员，可以举报或拉黑。</p>
  <h2>删除账号</h2>
  <p>在 iPhone App 的「我 → 删除账号」里操作，马上生效，不能恢复。</p>
</article>`
