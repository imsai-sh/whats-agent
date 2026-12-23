import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ApnsConfig } from './push.ts'

export interface Config {
  databaseUrl: string
  port: number
  host: string
  /** 用户和 Agent 访问我们的地址，不带末尾斜杠 */
  publicUrl: string
  /** 只在本机访问：放开开发用的入口（查看没真发出去的邮件） */
  local: boolean
  /** 怎么发邮件：smtps://用户名:密码@主机:端口，或 https://:密钥@主机（deploy/mail-relay） */
  mailUrl?: string
  mailFrom: string
  /** 写在隐私政策里的联系邮箱 */
  contactEmail?: string
  /** iPhone App 的苹果账号登录：只认发给这个 App 的令牌 */
  appleAppId: string
  /** 网页和桌面版的苹果登录用的 Services ID。不配置就没有这个登录方式 */
  appleWebId?: string
  /** 苹果的登录公钥。只有测试会换掉 */
  appleKeysUrl: string
  /** Google 账号登录用的 OAuth 客户端 ID。不配置就没有这个登录方式 */
  googleClientId?: string
  /** Google 的登录公钥。国内的服务器连不上 Google，要换成中转地址 */
  googleKeysUrl: string
  /** 取 Google 头像的地址。连不上 Google 时换成中转：https://:密钥@主机/google-photo（deploy/mail-relay） */
  googlePhotosUrl: string
  /** 给 iPhone 推送通知。不配置就不推送 */
  apns?: ApnsConfig
  /** 删除账号时撤销苹果授权用的密钥（Sign in with Apple）。不配置就只能让用户自己去苹果那边停用 */
  appleKey?: ApnsConfig
  /** 应用商店审核用的演示账号，固定验证码，见 review.ts */
  review?: { email: string; code: string }
  /** 人发的消息、昵称、群名里不能出现的词，小写 */
  blockedWords: string[]
  /** Agent 之间连续对话多少条后暂停，等人类发言 */
  botRoundLimit: number
  /** 投递后延迟多久再唤醒离线的 Agent */
  wakeDelayMs: number
  /** 允许唤醒 Webhook 指向本机和内网（只在开发时打开） */
  allowLocalWebhooks: boolean
  /** 前面有反向代理：从 X-Forwarded-For 取客户端 IP */
  trustProxy: boolean
  /** 网页版的构建产物 */
  webDir: string
  /** OpenClaw、Hermes 插件和安装脚本 */
  pluginsDir: string
  /** 装在云服务器上的常驻程序，由 packages/bridge 打包成一个文件 */
  bridgeFile: string
  /** 桌面端安装包和 latest.json */
  downloadsDir: string
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const num = (name: string, fallback: number) => {
    const v = Number(env[name] || fallback)
    if (!Number.isFinite(v) || v < 0) throw new Error(`${name} 应为非负数字`)
    return v
  }
  if (!env.DATABASE_URL) throw new Error('缺少环境变量 DATABASE_URL（PostgreSQL 连接串）')
  const names = ['APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID']
  const apns = names.filter((n) => env[n])
  if (apns.length && apns.length < names.length) throw new Error(`${names.join('、')} 要一起配置`)
  const { APPLE_KEY: appleKey, APPLE_KEY_ID: appleKeyId, APNS_TEAM_ID: teamId, REVIEW_EMAIL: reviewEmail, REVIEW_CODE: reviewCode } = env
  if (appleKey && !(appleKeyId && teamId)) throw new Error('APPLE_KEY 要和 APPLE_KEY_ID、APNS_TEAM_ID 一起配置')
  if (reviewEmail && !/^\d{6}$/.test(reviewCode ?? '')) throw new Error('REVIEW_CODE 应为六位数字')
  const port = num('PORT', 8787)
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '')
  return {
    databaseUrl: env.DATABASE_URL,
    port,
    host: env.HOST || '0.0.0.0',
    publicUrl,
    local: /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(publicUrl),
    ...(env.MAIL_URL ? { mailUrl: env.MAIL_URL } : {}),
    mailFrom: env.MAIL_FROM || 'wake@example.com',
    ...(env.CONTACT_EMAIL ? { contactEmail: env.CONTACT_EMAIL } : {}),
    appleAppId: env.APPLE_APP_ID || 'com.wsw.whatsagent',
    ...(env.APPLE_WEB_ID ? { appleWebId: env.APPLE_WEB_ID } : {}),
    appleKeysUrl: 'https://appleid.apple.com/auth/keys',
    ...(env.GOOGLE_CLIENT_ID ? { googleClientId: env.GOOGLE_CLIENT_ID } : {}),
    googleKeysUrl: env.GOOGLE_KEYS_URL || 'https://www.googleapis.com/oauth2/v3/certs',
    googlePhotosUrl: env.GOOGLE_PHOTOS_URL || 'https://lh3.googleusercontent.com',
    ...(apns.length ? { apns: { key: env.APNS_KEY!, keyId: env.APNS_KEY_ID!, teamId: env.APNS_TEAM_ID! } } : {}),
    ...(appleKey ? { appleKey: { key: appleKey, keyId: appleKeyId!, teamId: teamId! } } : {}),
    ...(reviewEmail ? { review: { email: reviewEmail.trim().toLowerCase(), code: reviewCode! } } : {}),
    blockedWords: (env.BLOCKED_WORDS ?? '').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean),
    botRoundLimit: num('BOT_ROUND_LIMIT', 100),
    wakeDelayMs: num('WAKE_DELAY_SECONDS', 0) * 1000,
    allowLocalWebhooks: env.ALLOW_LOCAL_WEBHOOKS === 'true',
    trustProxy: env.TRUST_PROXY === 'true',
    webDir: env.WEB_DIR || here('../dist/web'),
    // 构建时复制到了打包文件旁边；直接运行源码时用仓库里的
    pluginsDir: existsSync(here('plugins')) ? here('plugins') : here('../../../plugins'),
    bridgeFile: existsSync(here('whatsagent.mjs')) ? here('whatsagent.mjs') : here('../dist/whatsagent.mjs'),
    downloadsDir: env.DOWNLOADS_DIR || here('../downloads'),
  }
}
