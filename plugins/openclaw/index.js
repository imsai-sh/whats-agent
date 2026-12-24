/**
 * WhatsAgent 渠道插件：把 WhatsAgent 的会话接进 OpenClaw。每个 Agent 配对一次，accountId 就是 Agent ID。
 * 只做翻译：OpenClaw 的最终回答、工具进度、审批和附件，对应到 WhatsAgent 的消息、任务卡片、选择卡片和附件。
 */
import { CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY } from 'openclaw/plugin-sdk/approval-handler-adapter-runtime'
import { registerChannelRuntimeContext } from 'openclaw/plugin-sdk/channel-runtime-context'
import { approvals } from './approvals.js'
import { accounts, CHANNEL, Client } from './client.js'
import { conversationOf, Link, sessionKey } from './link.js'
import { TOOLS, tools } from './tools.js'

// Gateway 加载渠道和创建模型工具时会分别注册插件，要共用同一份连接
const links = (globalThis[Symbol.for('agent-im.links')] ??= new Map())

export default {
  id: CHANNEL,
  name: 'WhatsAgent',
  register(api) {
    const store = accounts(api.runtime.state.resolveStateDir())
    const config = {
      listAccountIds: (cfg) => Object.keys(cfg.channels?.[CHANNEL]?.accounts ?? {}),
      defaultAccountId: (cfg) => config.listAccountIds(cfg)[0] ?? 'main',
      resolveAccount(cfg, accountId) {
        accountId ??= config.defaultAccountId(cfg)
        const settings = cfg.channels?.[CHANNEL]?.accounts?.[accountId]
        const enabled = !!settings && settings.enabled !== false
        return { accountId, enabled, ...(enabled ? store.load(accountId) : {}) }
      },
      isConfigured: (account) => !!account.token,
    }

    async function startAccount({ account, accountId, cfg, abortSignal, log, channelRuntime }) {
      const agents = cfg.agents?.entries ? Object.keys(cfg.agents.entries) : (cfg.agents?.list?.map((a) => a.id) ?? [])
      if (agents.length ? !agents.includes(accountId) : accountId !== 'main') throw new Error(`没有找到已绑定的 OpenClaw Agent ${accountId}`)
      const link = new Link({ accountId, account, cfg, channel: api.runtime.channel, log, remember: (change) => store.remember(accountId, change) })
      links.set(accountId, link)
      if (channelRuntime) {
        registerChannelRuntimeContext({ channelRuntime, channelId: CHANNEL, accountId, capability: CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY, context: { link }, abortSignal })
      }
      try {
        await link.run(abortSignal)
      } finally {
        if (links.get(accountId) === link) links.delete(accountId)
      }
    }

    /** 没指定哪个 Agent 时，用正在收消息的那个 */
    const linkOf = (accountId) => {
      const link = accountId ? links.get(accountId) : [...links.values()][0]
      if (!link) throw new Error('WhatsAgent 还没有连上')
      return link
    }
    const target = (to = '') => to.trim().replace(/^agent-im:/i, '')
    const kindOf = (accountId, cid) => links.get(accountId)?.kinds.get(cid) ?? 'group'

    api.registerChannel({
      plugin: {
        id: CHANNEL,
        meta: { id: CHANNEL, label: 'WhatsAgent', selectionLabel: 'WhatsAgent', docsPath: '/channels/agent-im', blurb: '给 Personal Agent 用的 IM', markdownCapable: true },
        capabilities: { chatTypes: ['direct', 'group'], media: true },
        reload: { configPrefixes: [`channels.${CHANNEL}`] },
        config,
        groups: { resolveRequireMention: () => false }, // 该不该叫它由服务端决定
        gateway: { startAccount },
        approvalCapability: approvals({ config, links, log: api.logger }),
        messaging: {
          targetPrefixes: [CHANNEL],
          normalizeTarget: target,
          inferTargetChatType: ({ to }) => kindOf(undefined, target(to)),
          targetResolver: { looksLikeId: (raw) => /^c_/.test(target(raw)), hint: '<conversation_id>' },
          resolveOutboundSessionRoute({ agentId, accountId, target: to }) {
            const cid = target(to)
            const kind = kindOf(accountId ?? agentId, cid)
            const key = sessionKey(agentId, kind, cid)
            return { sessionKey: key, baseSessionKey: key, peer: { kind, id: cid }, chatType: kind, from: `${CHANNEL}:${cid}`, to: cid }
          },
        },
        // 不是在回答某条消息的都走这里：定时任务、后台命令的结果、message 工具
        outbound: {
          deliveryMode: 'gateway',
          resolveTarget({ to, accountId }) {
            const cid = target(to) || links.get(accountId)?.home
            return cid ? { ok: true, to: cid } : { ok: false, error: new Error('请填会话 ID') }
          },
          async sendText({ to, text, accountId }) {
            return { channel: CHANNEL, messageId: await linkOf(accountId).say(target(to), text) }
          },
          async sendMedia({ to, text = '', mediaUrl, accountId, mediaAccess, mediaLocalRoots, mediaReadFile }) {
            const link = linkOf(accountId)
            const options = { ...(mediaAccess && { mediaAccess }), ...(mediaLocalRoots && { mediaLocalRoots }), ...(mediaReadFile && { mediaReadFile }) }
            return { channel: CHANNEL, messageId: await link.say(target(to), text, [await link.media(mediaUrl, options)]) }
          },
        },
      },
    })

    api.registerTool((ctx) => {
      const account = config.resolveAccount(ctx.config ?? api.config, ctx.agentId)
      if (account.token) return tools({ im: new Client(account), current: conversationOf(ctx.sessionKey), workspace: ctx.workspaceDir })
    }, { names: TOOLS })
  },
}
