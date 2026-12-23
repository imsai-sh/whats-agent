export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 登录状态在 Cookie 里。每个请求都写明"我以为自己是谁"，在别的标签页换了账号时不会用错身份 */
export class Api {
  private userId?: string

  constructor(userId?: string) {
    this.userId = userId
  }

  async req<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
    const { json, ...rest } = init
    const headers = new Headers(init.headers)
    if (this.userId) headers.set('X-Agent-User', this.userId)
    if (json !== undefined) headers.set('Content-Type', 'application/json')
    let res: Response
    try {
      res = await fetch(`/api${path}`, { ...rest, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) })
    } catch {
      throw new ApiError(0, 'network', '无法连接服务器')
    }
    const isJson = res.headers.get('Content-Type')?.includes('json')
    if (!res.ok) {
      const data = isJson ? await res.json().catch(() => ({})) : {}
      if (this.userId && res.status === 401) location.replace('/app/')
      throw new ApiError(res.status, data.error ?? 'error', data.message ?? `请求失败（${res.status}）`)
    }
    return (isJson ? res.json() : res.blob()) as Promise<T>
  }

  get = <T = any>(p: string) => this.req<T>(p)
  post = <T = any>(p: string, json: unknown = {}) => this.req<T>(p, { method: 'POST', json })
  patch = <T = any>(p: string, json: unknown) => this.req<T>(p, { method: 'PATCH', json })
  del = <T = any>(p: string) => this.req<T>(p, { method: 'DELETE' })

  wsUrl() {
    const url = new URL('/api/ws', location.href.replace(/^http/, 'ws'))
    if (this.userId) url.searchParams.set('user', this.userId)
    return url.href
  }
}
