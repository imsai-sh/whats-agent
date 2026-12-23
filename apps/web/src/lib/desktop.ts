import { DESKTOP_API, isBridge, isNewer, type AgentInfo, type DesktopApi, type DesktopUpdate, type LocalAgent, type LocalBot } from '@agent-im/protocol'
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
export const APP_NAME = desktop ? 'WhatsAgent' : 'Agent IM'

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

/** 扫描到的 Agent。bot 是已经接进来、属于我的那个；同一家建了几个，就各占一行 */
export interface FoundAgent extends LocalAgent {
  key: string
  bot?: AgentInfo
  /** 由这台电脑上的 Bridge 驱动时才有 */
  local?: LocalBot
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
  return found?.flatMap((a): FoundAgent[] => {
    const key = `${a.vendor}:${a.id}`
    if (!isBridge(a.vendor)) {
      const bot = mine.find((m) => m.id === a.agentId)
      return [{ ...a, key, ...(bot ? { bot } : {}) }]
    }
    const rows = bots.flatMap((local) => {
      const bot = local.vendor === a.vendor && mine.find((m) => m.id === local.agentId)
      return bot ? [{ ...a, key: bot.id, name: bot.name, bot, local }] : []
    })
    return rows.length ? rows : [{ ...a, key }]
  })
}

/** 把扫描到的接进来。主人在系统弹窗里点了取消时返回 undefined */
export async function connectLocal(client: ChatClient, agent: LocalAgent, name = agent.name) {
  const { code } = await client.createPairing(agent.vendor, name)
  const connected = await local!.connect({ vendor: agent.vendor, id: agent.id, code })
  if (!connected) return
  await client.refresh()
  return connected
}

/** 拨动开关。第一次启用时先接进来，之后只是停用和恢复。主人取消了就什么都不变 */
export async function setLocalEnabled(client: ChatClient, agent: FoundAgent, enabled: boolean) {
  if (agent.bot) return local!.setEnabled({ agentId: agent.bot.id, enabled })
  await connectLocal(client, agent)
}
