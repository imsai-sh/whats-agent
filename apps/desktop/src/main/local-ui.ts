import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WebContents } from 'electron'

/**
 * 只在测试版里：界面用打包进来的，其他请求照旧发给服务器，这样不用上线就能对着真实数据试。
 * 打包前设 VITE_LOCAL_UI=1，并把 apps/server/dist/web/app 复制到 out/ui。正式打包时整段都不会带上。
 */
export async function useLocalUi(web: WebContents, home: string) {
  const dir = join(import.meta.dirname, '../ui')
  const types: Record<string, string> = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2' }
  const cdp = web.debugger
  cdp.attach('1.3')
  cdp.on('message', async (_e, method, p) => {
    if (method !== 'Fetch.requestPaused') return
    const { requestId, request, responseStatusCode, responseHeaders = [] } = p
    const { pathname } = new URL(request.url)
    const file = pathname === new URL(home).pathname ? 'index.html' : pathname.slice(new URL(home).pathname.length)
    // 没登录时服务器会让它跳去登录页，那就照旧
    const body = file.includes('..') || (responseStatusCode && responseStatusCode !== 200) ? undefined : await readFile(join(dir, file)).catch(() => undefined)
    const drop = /^(content-length|content-encoding|etag|last-modified)$/i
    await (body
      ? cdp.sendCommand('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: responseStatusCode ? responseHeaders.filter((h: { name: string }) => !drop.test(h.name)) : [{ name: 'Content-Type', value: types[file.split('.').at(-1)!] ?? 'application/octet-stream' }, { name: 'Cache-Control', value: 'no-store' }],
          body: body.toString('base64'),
        })
      : cdp.sendCommand('Fetch.continueRequest', { requestId })
    ).catch(() => {})
  })
  await cdp.sendCommand('Fetch.enable', { patterns: [{ urlPattern: home, resourceType: 'Document', requestStage: 'Response' }, { urlPattern: `${home}assets/*` }] })
}
