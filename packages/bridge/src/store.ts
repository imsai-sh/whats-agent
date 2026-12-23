import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BridgeVendor } from '@agent-im/protocol'
import type { Account } from './im.ts'

/** 接在这台电脑上的一个 Agent */
export interface Bot extends Account {
  vendor: BridgeVendor
  /** 它自己的文件夹 */
  dir: string
  /** 主人停用了它 */
  disabled?: boolean
  /** 每个会话各有一份上下文：群里聊的不会带进私聊，反过来也一样。aside：之后它回答过外人，那些话不在上下文里 */
  sessions: Record<string, { id?: string; seen: number; aside?: boolean }>
}

/** 保存令牌的方式。桌面端用系统钥匙串加密，命令行只靠文件权限 */
export interface Vault {
  seal(token: string): string
  open(sealed: string): string
}

export const plain: Vault = { seal: (s) => s, open: (s) => s }

export class Store {
  readonly file: string
  private vault: Vault
  readonly bots: Bot[]

  constructor(file: string, vault: Vault = plain) {
    this.file = file
    this.vault = vault
    let raw: string | undefined
    try {
      raw = readFileSync(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    this.bots = raw ? (JSON.parse(raw) as Bot[]).map((b) => ({ ...b, token: vault.open(b.token) })) : []
  }

  add(bot: Bot) {
    this.bots.push(bot)
    this.save()
  }

  remove(agentId: string) {
    const i = this.bots.findIndex((b) => b.agentId === agentId)
    if (i < 0) return
    this.bots.splice(i, 1)
    this.save()
  }

  /** 先写到旁边再改名，写到一半断电也不会丢掉原来的 */
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(this.bots.map((b) => ({ ...b, token: this.vault.seal(b.token) })), null, 2), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, this.file)
  }
}
