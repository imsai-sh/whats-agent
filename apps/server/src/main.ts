import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { serve } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import type { App } from './app.ts'
import { loadConfig, type Config } from './config.ts'
import { Db, migrate } from './db.ts'
import { startHousekeeping } from './housekeeping.ts'
import { Live } from './live.ts'
import { createMailer, type Mailer } from './mail.ts'
import { Apns } from './push.ts'
import { startReview } from './review.ts'
import { startWakeLoop } from './wake.ts'
import { createWeb } from './web.ts'

// 发信、推送、苹果登录都要连境外。Node 默认每个地址只等 250 毫秒，线路丢一个包就算连不上；
// 3.5 秒够系统自己重发两次
setDefaultAutoSelectFamilyAttemptTimeout(3500)

/** 启动整个服务 */
export async function start(config: Config, mail: Mailer = createMailer(config)) {
  const app: App = { config, db: new Db(config.databaseUrl), live: new Live(), mail, ...(config.apns ? { apns: new Apns(config.apns, config.appleAppId) } : {}) }
  await migrate(app.db)

  const server = serve({
    fetch: createWeb(app).fetch,
    port: config.port,
    hostname: config.host,
    websocket: { server: new WebSocketServer({ noServer: true, maxPayload: 1024 }) },
  })
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const stopWakes = startWakeLoop(app)
  const stopHousekeeping = startHousekeeping(app)
  if (config.review) {
    app.review = startReview(app, config.review.email)
    await app.review.prepare()
  }

  return {
    app,
    /** 停机：不再接新请求，让长轮询立即返回，等手上的事做完 */
    async stop() {
      const closed = new Promise((resolve) => server.close(resolve))
      app.review?.stop()
      app.live.shutdown()
      stopHousekeeping()
      await stopWakes()
      if ('closeIdleConnections' in server) server.closeIdleConnections()
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000).unref())])
      app.apns?.close()
      await app.db.close()
    },
  }
}

if (import.meta.main) {
  const config = loadConfig()
  const { stop } = await start(config)
  console.log(`WhatsAgent 已启动：${config.publicUrl}（监听 ${config.host}:${config.port}）`)
  if (!config.mailUrl) console.warn('没有配置 MAIL_URL：登录验证码等邮件只会打印在日志里')
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void stop().then(() => process.exit(0)))
  }
}
