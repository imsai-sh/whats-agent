import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { WebContents } from 'electron'
import { WebSocketServer } from 'ws'

type Message = { id: number; method: string; params?: Record<string, any>; sessionId?: string }

/**
 * agent-browser 要连一个 Chrome 的调试端口。Electron 自己的调试端口会把整个 App 交出去，
 * 所以这里只转接一个页面：只听本机，地址里带随机令牌，用完就关。
 */
export async function serveCdp(web: WebContents): Promise<{ url: string; close: () => void }> {
  const token = randomBytes(24).toString('hex')
  const http = createServer((_req, res) => res.writeHead(404).end())
  // 网页发起的连接都带 Origin，一律不接
  const wss = new WebSocketServer({ server: http, verifyClient: ({ req }: { req: { url?: string; headers: { origin?: string } } }) => req.url === `/${token}` && !req.headers.origin })
  web.debugger.attach('1.3')

  const target = () => ({ targetId: 'page', type: 'page', title: web.getTitle(), url: web.getURL(), attached: true, canAccessOpener: false })
  wss.on('connection', (ws) => {
    const sessions = new Set<string>()
    const forward = (_e: unknown, method: string, params: unknown, child?: string) => {
      for (const s of sessions) ws.send(JSON.stringify({ method, params, sessionId: child || s }))
    }
    web.debugger.on('message', forward)
    ws.on('close', () => web.debugger.off('message', forward))
    ws.on('error', () => ws.terminate())

    /** 浏览器级的命令由这里回答，它只看得到这一个页面。返回 undefined 的转给页面 */
    const answer = (method: string): object | undefined => {
      switch (method) {
        case 'Target.getTargets':
          return { targetInfos: [target()] }
        case 'Target.getTargetInfo':
          return { targetInfo: target() }
        case 'Target.attachToTarget': {
          const sessionId = `s${sessions.size + 1}`
          sessions.add(sessionId)
          return { sessionId }
        }
        case 'Target.setDiscoverTargets':
        case 'Target.setAutoAttach':
        case 'Target.activateTarget':
        case 'Target.detachFromTarget':
        // 不把窗口抢到最前面
        case 'Page.bringToFront':
          return {}
        case 'Browser.getVersion':
          return { protocolVersion: '1.3', product: `Chrome/${process.versions.chrome}`, revision: '', userAgent: '', jsVersion: '' }
      }
      if (/^(Target|Browser|Storage)\./.test(method)) throw new Error(`不支持 ${method}`)
    }
    ws.on('message', async (data) => {
      const { id, method, params, sessionId } = JSON.parse(String(data)) as Message
      const reply = (r: object) => ws.send(JSON.stringify({ id, ...r, ...(sessionId ? { sessionId } : {}) }))
      try {
        const child = sessionId && !sessions.has(sessionId) ? sessionId : undefined
        reply({ result: answer(method) ?? (await web.debugger.sendCommand(method, params, child)) })
      } catch (e) {
        reply({ error: { code: -32000, message: (e as Error).message } })
      }
    })
  })

  const close = () => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    http.close()
    if (!web.isDestroyed() && web.debugger.isAttached()) web.debugger.detach()
  }
  try {
    await new Promise<void>((ok, no) => http.once('error', no).listen(0, '127.0.0.1', ok))
  } catch (e) {
    close()
    throw e
  }
  return { url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}/${token}`, close }
}
