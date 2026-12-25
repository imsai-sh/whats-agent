import type { LocalAgent, LocalBot } from './desktop.ts'

/**
 * 没有桌面的机器（云服务器）：装一个常驻程序，主人在任何一个客户端里开关上面的 Agent。
 * 机器自己来领任务，不用开放端口。能做的事和桌面版开放给网页的一样：只能从扫描到的里面选，不接受命令和路径。
 */

/** 机器上报的现状 */
export interface MachineReport {
  /** 扫描到的 */
  found: LocalAgent[]
  /** 由它驱动的。文件夹位置不上报 */
  bots: Omit<LocalBot, 'dir'>[]
}

export type MachineJob = { id: string } & (
  | { do: 'connect'; vendor: Exclude<LocalAgent['vendor'], 'orca'>; agent: string; code: string }
  | { do: 'enable'; agentId: string; enabled: boolean }
)

/** 做完一件事的结果。note：还差一步，要主人自己做 */
export interface MachineResult {
  error?: string
  agentId?: string
  note?: string
  /** Orca 的 Bot 要主人把这段话发给它，才算接完 */
  prompt?: string
  code?: string
}

/** 给主人看的 */
export interface MachineInfo extends MachineReport {
  id: string
  name: string
  online: boolean
}
