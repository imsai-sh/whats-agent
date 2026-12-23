import type { MemberKind } from '@agent-im/protocol'
import { DAY } from './app.ts'

/** 判断"这句话是接着跟谁说的"需要的信息，按时间从新到旧 */
export interface Turn {
  senderId: string
  senderKind: MemberKind
  mentions: string[]
  createdAt: number
}

export const FLOOR_DEPTH = 8

/**
 * 自然追问：群里 @ 过一个 Agent 之后，接着说的话不用再 @，仍然算是对它说的。
 * 从最近一条往回看：
 * - 是 Agent 说的（或它的任务进度）：接着它说；
 * - 是我自己说的、没 @ 人：连着说的几句，继续往回看；
 * - 是我自己说的、只 @ 了一个 Agent：它还没回，补充给它；@ 了好几个就分不清了；
 * - 是别的真人说的：现在是人和人在聊，不打扰 Agent。
 */
export function followUpTarget(senderId: string, at: number, recent: Turn[], isAgent: (id: string) => boolean): string | undefined {
  for (const t of recent.slice(0, FLOOR_DEPTH)) {
    if (at - t.createdAt > DAY) return
    if (t.senderKind === 'agent') return isAgent(t.senderId) ? t.senderId : undefined
    if (t.senderId !== senderId) return
    if (!t.mentions.length) continue
    const agents = t.mentions.filter(isAgent)
    return agents.length === 1 && t.mentions.length === 1 ? agents[0] : undefined
  }
}
