/** OpenClaw 需要批准时，在原来的会话里发一张选择卡片，只有主人能点 */
import { createApproverRestrictedNativeApprovalCapabilityAsync } from 'openclaw/plugin-sdk/approval-delivery-runtime'
import { resolveApprovalOverGateway } from 'openclaw/plugin-sdk/approval-gateway-runtime'
import { createChannelApprovalNativeRuntimeAdapterAsync } from 'openclaw/plugin-sdk/approval-handler-runtime'
import { CHANNEL, Rejected } from './client.js'

const OPTIONS = {
  'allow-once': { label: '允许', tone: 'primary' },
  'allow-always': { label: '以后都允许' },
  deny: { label: '拒绝', tone: 'danger' },
}
const KINDS = ['exec', 'plugin', 'system-agent']
const LONGEST = 3500

export function approvals({ config, links, log }) {
  const isConfigured = ({ cfg, accountId }) => !!config.resolveAccount(cfg, accountId).token
  const ownerOf = ({ cfg, accountId }) => links.get(accountId)?.owner ?? config.resolveAccount(cfg, accountId).owner
  const isOwner = (p) => !!p.senderId && p.senderId === ownerOf(p)
  /** 只管从 WhatsAgent 里发起的 */
  const origin = ({ request: { request: r }, accountId }) =>
    r.turnSourceChannel === CHANNEL && r.turnSourceTo && (!accountId || r.turnSourceAccountId === accountId) ? { to: r.turnSourceTo, accountId: r.turnSourceAccountId } : null

  const runtime = createChannelApprovalNativeRuntimeAdapterAsync({
    eventKinds: KINDS,
    availability: { isConfigured, shouldHandle: (p) => isConfigured(p) && !!origin(p) },
    presentation: {
      buildPendingPayload: ({ view }) => view,
      buildResolvedResult: () => ({ kind: 'clear-actions' }),
      buildExpiredResult: () => ({ kind: 'clear-actions' }),
    },
    transport: {
      prepareTarget: ({ plannedTarget: { target } }) => ({ dedupeKey: `${target.accountId}:${target.to}`, target }),
      async deliverPending({ cfg, view, request, approvalKind, preparedTarget: { to, accountId } }) {
        const link = links.get(accountId)
        if (!link) return null
        const resolve = (decision) =>
          resolveApprovalOverGateway({ cfg, approvalId: request.id, approvalKind, decision, channel: CHANNEL, accountId, senderId: link.owner, conversationId: to })
        const command = view.commandText ?? ''
        // 命令的 description 永远是同一句「需要批准」，标题已经说了
        const detail = [command, view.warningText, view.operationSummary, approvalKind !== 'exec' && view.description].filter(Boolean).join('\n\n')
        if (detail.length > LONGEST) {
          // 不能让主人批准看不全的东西
          await resolve('deny')
          await link.say(to, '有件事要你批准，但内容太长没法完整给你看，已经替你拒绝了。')
          return null
        }
        const options = view.actions.filter((a) => OPTIONS[a.decision]).map((a) => ({ id: a.decision, ...OPTIONS[a.decision] }))
        const args = { conversation_id: to, key: `approval:${request.id}`, title: approvalKind === 'exec' ? '允许运行这条命令？' : view.title.slice(0, 180), options, detail }
        const turn = link.turns.get(to)
        await turn?.wait(request.id)
        let first
        try {
          first = await link.im.insist('request_decision', { ...args, timeout_seconds: 0 })
        } catch (e) {
          turn?.resume(request.id)
          if (!(e instanceof Rejected)) throw e
          await resolve('deny') // 主人不在这个会话里
          await link.say(to, `有件事要主人批准，但没法在这里问：${e.message}`)
          return null
        }
        const entry = { link, args, control: new AbortController(), turn }
        void wait(entry, first, resolve, request.id)
        return entry
      },
    },
    interactions: {
      clearPendingActions: ({ entry }) => withdraw(entry),
      cancelDelivered: ({ entry }) => withdraw(entry),
    },
    observe: { onDeliveryError: ({ error }) => log.error(`审批没能发出去：${error?.message ?? error}`) },
  })

  /** 等主人选。已经在别处处理了的，withdraw 会让这里停下 */
  async function wait({ link, args, control: { signal }, turn }, r, resolve, id) {
    try {
      while (r.status === 'pending') r = await link.im.insist('request_decision', { ...args, timeout_seconds: 50 }, signal)
      await resolve(r.choice ?? 'deny')
    } catch (e) {
      if (!signal.aborted) log.error(`审批结果没能送到：${e.message}`)
    } finally {
      turn?.resume(id)
    }
  }

  async function withdraw({ link, args, control }) {
    control.abort()
    await link.im.insist('request_decision', { ...args, cancel: true })
  }

  return createApproverRestrictedNativeApprovalCapabilityAsync({
    channel: CHANNEL,
    channelLabel: 'WhatsAgent',
    listAccountIds: config.listAccountIds,
    hasApprovers: (p) => !!ownerOf(p),
    isExecAuthorizedSender: isOwner,
    isNativeDeliveryEnabled: async (p) => isConfigured(p),
    resolveNativeDeliveryMode: () => 'channel',
    requireMatchingTurnSourceChannel: true,
    resolveSuppressionAccountId: ({ target, request }) => target.accountId ?? request.request.turnSourceAccountId ?? undefined,
    resolveOriginTarget: origin,
    nativeRuntimeAsync: runtime,
  })
}
