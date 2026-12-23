import { useEffect, useState } from 'react'
import { Workspace } from './components/Workspace.tsx'
import { ChatClient, loadSession } from './lib/client.ts'

export function App() {
  const [client, setClient] = useState<ChatClient>()
  const [error, setError] = useState('')

  useEffect(() => {
    let c: ChatClient | undefined
    async function start() {
      c = new ChatClient(await loadSession())
      await c.start()
      setClient(c)
    }
    start().catch((e) => (e?.status === 401 ? location.replace('/login?next=/app/') : setError(e?.message ?? String(e))))
    // 浏览器从前进后退缓存中恢复旧标签时，重新检查当前会话。
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) location.reload()
    }
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pageshow', restore)
      c?.stop()
    }
  }, [])

  if (error) {
    return (
      <div className="splash">
        <div className="splash-card">
          <p role="alert">{error}</p>
          <button className="btn" onClick={() => location.reload()}>重试</button>
          <form method="post" action="/logout"><button className="link">退出登录</button></form>
        </div>
      </div>
    )
  }
  if (!client) {
    return (
      <div className="splash">
        <div className="spinner" role="status" aria-label="正在连接" />
      </div>
    )
  }
  return <Workspace client={client} onLogout={() => client.logout().catch(() => setError('退出失败，请检查网络连接后重试。'))} />
}
