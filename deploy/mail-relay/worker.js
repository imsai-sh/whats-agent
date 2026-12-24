/**
 * 可选：用 Cloudflare 的发信服务替 WhatsAgent 发邮件。
 * 服务器上只放一个只能发信的密钥，发件人固定，不用把 Cloudflare 令牌放上去。
 * 另外转发 Google 的登录公钥和用户头像，给连不上 Google 的服务器用。公钥本来就是公开的，不用密钥。
 */
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/google-keys') {
      return fetch('https://www.googleapis.com/oauth2/v3/certs', { cf: { cacheTtl: 300, cacheEverything: true } })
    }
    if (!authorized(request, env.RELAY_KEY)) return new Response('unauthorized', { status: 401 })
    if (request.method === 'GET' && pathname.startsWith('/google-photo/')) {
      return fetch('https://lh3.googleusercontent.com' + pathname.slice('/google-photo'.length))
    }
    const { to, subject, text, html } = await request.json()
    try {
      await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: 'WhatsAgent' }, to, subject, text, ...(html ? { html } : {}) })
      return new Response(null, { status: 204 })
    } catch (e) {
      // 错误信息里可能有收件地址，只返回错误码
      return new Response(e.code ?? 'send_failed', { status: 502 })
    }
  },
}

function authorized(request, key) {
  if (!key) return false
  const encoder = new TextEncoder()
  const got = encoder.encode(request.headers.get('Authorization') ?? '')
  const want = encoder.encode(`Bearer ${key}`)
  return got.length === want.length && crypto.subtle.timingSafeEqual(got, want)
}
