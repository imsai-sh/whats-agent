import { DESKTOP_API, isBridge, isGateway, isNewer, VENDORS, type AgentInfo, type DesktopApi, type DesktopUpdate, type LocalAgent, type LocalBot, type LocalWaker, type MachineInfo } from '@agent-im/protocol'
import { useEffect, useState } from 'react'
import type { ChatClient } from './client.ts'

declare global {
  interface Window {
    agentIM?: DesktopApi
  }
}

/** 在桌面端里打开时才有 */
export const desktop = window.agentIM

/** 桌面版和 iPhone App 都叫 WhatsAgent */
export const APP_NAME = 'WhatsAgent'

/** 窗口自带毛玻璃，底色要半透明 */
export const glass = desktop?.platform === 'darwin' && !!desktop.setTheme

/** 桌面端安装包比网页旧，缺少网页要用的能力 */
export const desktopOutdated = !!desktop && desktop.api < DESKTOP_API

/** 能扫描、接入本机 Agent 的桌面端 */
export const local = desktop && !desktopOutdated ? desktop : undefined

/** 0.8.0 和更早的桌面版不会自己更新，也不告诉网页版本号，只能从浏览器标识里认 */
export const versionFromUserAgent = (ua: string) => /\b(?:Agent ?IM|WhatsAgent)\/(\d+(?:\.\d+)+)/.exec(ua)?.[1]

async function checkOldDesktop(): Promise<DesktopUpdate | undefined> {
  const current = versionFromUserAgent(navigator.userAgent)
  if (!current) return
  const res = await fetch('/download/latest.json', { cache: 'no-store' })
  const { version } = res.ok ? ((await res.json()) as { version: string }) : { version: '' }
  return isNewer(version, current) ? { current, latest: version, status: 'manual' } : { current, status: 'none' }
}

/** 桌面版的新版本。在浏览器里打开时没有 */
export function useDesktopUpdate(): DesktopUpdate | undefined {
  const [update, setUpdate] = useState<DesktopUpdate>()
  useEffect(() => {
    if (!desktop) return
    const load = () => void (desktop!.update?.() ?? checkOldDesktop()).then(setUpdate, () => {})
    load()
    if (desktop.onUpdate) return desktop.onUpdate(load)
    const timer = setInterval(load, 3_600_000)
    return () => clearInterval(timer)
  }, [])
  return update
}

/** 能在这台电脑上设置守护 Agent：Mac 上的新版桌面版 */
export const canGuard = !!desktop?.setWaker && desktop.platform === 'darwin'

/** 负责守护的是不是这台电脑，和它正在做什么 */
export function useLocalWaker() {
  const [waker, setWaker] = useState<LocalWaker | null>(null)
  useEffect(() => {
    if (!canGuard) return
    const load = () => void desktop!.waker!().then(setWaker, () => {})
    load()
    return desktop!.onChange(load)
  }, [])
  return waker
}

/** 接在这台电脑上的 Bot */
export function useLocalBots(): LocalBot[] {
  const [bots, setBots] = useState<LocalBot[]>([])
  useEffect(() => {
    if (!local) return
    const load = () => void local!.list().then(setBots, () => {})
    load()
    return local.onChange(load)
  }, [])
  return bots
}

/** 在这台电脑或我的服务器上扫描到的 Agent。bot 是已经接进来、属于我的那个；同一家建了几个，就各占一行 */
export interface FoundAgent extends LocalAgent {
  key: string
  bot?: AgentInfo
  /** 由那台机器上的 Bridge 驱动时才有 */
  local?: Omit<LocalBot, 'dir'>
  /** 在哪台服务器上。这台电脑上的没有 */
  machine?: string
}

/** 打开客户端就自动扫描。去装好或登录完再切回来，会重新扫描 */
export function useLocalAgents(mine: AgentInfo[]): FoundAgent[] | undefined {
  const bots = useLocalBots()
  const [found, setFound] = useState<LocalAgent[]>()
  useEffect(() => {
    const scan = () => void local?.scan().then(setFound, () => setFound([]))
    scan()
    window.addEventListener('focus', scan)
    return () => window.removeEventListener('focus', scan)
  }, [mine.length])
  return found && match(found, bots, mine)
}

export const machineAgents = (m: MachineInfo, mine: AgentInfo[]): FoundAgent[] =>
  match(m.found, m.bots, mine).map((a) => ({ ...a, key: `${m.id}:${a.key}`, machine: m.id }))

function match(found: LocalAgent[], bots: Omit<LocalBot, 'dir'>[], mine: AgentInfo[]) {
  return found.flatMap((a): FoundAgent[] => {
    const key = `${a.vendor}:${a.id}`
    if (!isBridge(a.vendor)) {
      const bot = mine.find((m) => (a.vendor === 'orca' ? m.localId === a.id : m.id === a.agentId))
      return [{ ...a, key, ...(bot ? { bot } : {}) }]
    }
    const rows = bots.flatMap((local) => {
      const bot = local.vendor === a.vendor && mine.find((m) => m.id === local.agentId)
      return bot ? [{ ...a, key: bot.id, name: bot.name, bot, local }] : []
    })
    return rows.length ? rows : [{ ...a, key }]
  })
}

/** 接好了就有 agentId。Orca 的要主人把提示词发给它，授权后才算接好 */
export type Connected = { agentId: string; note?: string } | { agentId?: undefined; code: string; prompt: string }

/** 把扫描到的接进来。主人在弹窗里点了取消时返回 undefined */
export async function connectLocal(client: ChatClient, agent: FoundAgent, name = agent.name): Promise<Connected | undefined> {
  if (agent.machine) {
    // 会改它的配置并重启，先说清楚。这台电脑上的由桌面版自己弹窗问
    const ask = `把 ${VENDORS[agent.vendor].label} 里的「${agent.name}」接进来？\n\n会给它装上 WhatsAgent 插件，然后重启它的 Gateway，要等一两分钟。${agent.elsewhere ? `它现在接在 ${agent.elsewhere}，会改接到这里。` : ''}`
    if (isGateway(agent.vendor) && !isBridge(agent.vendor) && !confirm(ask)) return
    const { agentId, note, code, prompt } = await client.operateMachine(agent.machine, { vendor: agent.vendor, agent: agent.id })
    if (code && prompt) return { code, prompt }
    return agentId ? { agentId, ...(note ? { note } : {}) } : undefined
  }
  const { code, prompt } = await client.createPairing(agent.vendor, name)
  const connected = await local!.connect({ vendor: agent.vendor, id: agent.id, code })
  if (!connected) return
  if (!connected.agentId) return { code, prompt }
  await client.refresh()
  return { ...connected, agentId: connected.agentId }
}

/** 拨动开关。第一次启用时先接进来，之后只是停用和恢复。主人取消了就什么都不变 */
export async function setLocalEnabled(client: ChatClient, agent: FoundAgent, enabled: boolean) {
  if (agent.bot && agent.machine) return void (await client.operateMachine(agent.machine, { agentId: agent.bot.id, enabled }))
  if (agent.bot) return local!.setEnabled({ agentId: agent.bot.id, enabled })
  await connectLocal(client, agent)
}
