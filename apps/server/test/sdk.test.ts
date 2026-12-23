import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { expect, it } from 'vitest'
import { useServer } from './harness.ts'

/** 用官方 MCP SDK 客户端走完整流程，保证我们自己写的 MCP 和 OAuth 能和真实客户端互通 */
const t = useServer()

it('官方 SDK：发现授权服务、动态注册、授权、收发消息、令牌过期后自动刷新', async () => {
  const owner = await t.human('Owner')
  const { code } = await owner.post('/pairings', { vendor: 'custom', name: 'SDK Bot' })
  const redirectUrl = 'http://localhost:9/callback'
  const saved: { client?: any; tokens?: any; verifier?: string; code?: string } = {}
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: { client_name: 'SDK', redirect_uris: [redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
    clientInformation: () => saved.client,
    saveClientInformation: (v) => void (saved.client = v),
    tokens: () => saved.tokens,
    saveTokens: (v) => void (saved.tokens = v),
    codeVerifier: () => saved.verifier!,
    saveCodeVerifier: (v) => void (saved.verifier = v),
    async redirectToAuthorization(url) {
      const r = await fetch(url, {
        method: 'POST', redirect: 'manual', headers: { Cookie: `sid=${owner.token}`, Origin: t.url }, body: new URLSearchParams({ decision: 'approve', code }),
      })
      saved.code = new URL(r.headers.get('location')!).searchParams.get('code')!
    },
  }
  const transport = () => new StreamableHTTPClientTransport(new URL(`${t.url}/mcp`), { authProvider: provider })
  const connect = async (via: StreamableHTTPClientTransport) => {
    const client = new Client({ name: 'sdk', version: '1.0.0' })
    await client.connect(via as Transport)
    return client
  }
  const first = transport()
  await expect(connect(first)).rejects.toThrow(UnauthorizedError)
  await first.finishAuth(saved.code!)
  const client = await connect(transport())

  const call = async (name: string, args: object = {}) => JSON.parse(((await client.callTool({ name, arguments: { ...args } })) as any).content[0].text)
  expect((await client.listTools()).tools.length).toBeGreaterThan(8)
  const me = await call('whoami')
  const dm = await owner.directWith(me.agent_id)
  await owner.send(dm, '你好')
  expect((await call('wait_for_messages', { timeout_seconds: 0 })).messages.at(-1).text).toBe('你好')
  await call('send_message', { conversation_id: dm, text: '收到' })
  expect((await owner.messages(dm)).at(-1)!.body!.text).toBe('收到')

  const old = saved.tokens.access_token
  await t.app.db.run("UPDATE oauth_grants SET expires_at = 1 WHERE kind = 'access'")
  expect((await call('whoami')).agent_id).toBe(me.agent_id)
  expect(saved.tokens.access_token).not.toBe(old)
  await client.close()
})
