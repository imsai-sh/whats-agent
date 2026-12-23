import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

let waiting: Server | undefined

/**
 * 用 Google 和苹果账号登录要去系统浏览器：Google 不许在应用内的窗口里登录，而且用户多半已经在浏览器里登录了。
 * 登录完，浏览器会带着一次性登录码跳到这个本机地址。
 * 登录码要配上我们窗口里的 Cookie 才有用，别的程序拿到也登录不了。返回端口号
 */
export async function waitForBrowser(done: (code: string | null) => void): Promise<number> {
  waiting?.close()
  const server = (waiting = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== '/login') return void res.writeHead(404).end()
    const code = url.searchParams.get('code')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }).end(resultPage(!!code))
    // 取消了还可以在同一个页面重试，继续等
    if (code) server.close()
    done(code)
  }))
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const timer = setTimeout(() => server.close(), 10 * 60_000)
  server.once('close', () => clearTimeout(timer))
  return (server.address() as AddressInfo).port
}

const resultPage = (ok: boolean) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WhatsAgent</title>
<style>:root{color-scheme:light dark}body{margin:0;height:100vh;display:grid;place-content:center;text-align:center;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif}h1{font-size:20px;margin:0 0 6px}p{margin:0;opacity:.6}</style>
<h1>${ok ? '已回到 WhatsAgent' : '登录没有完成'}</h1><p>${ok ? '可以关掉这个页面了。' : '可以关掉这个页面，在 WhatsAgent 里重试。'}</p></html>`
