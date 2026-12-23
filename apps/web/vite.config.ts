import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** 服务端在 /app/ 下提供构建结果。开发时除了界面本身，其余请求都转给本机的服务端 */
const server = process.env.AGENT_IM_SERVER || 'http://localhost:8787'

export default defineConfig({
  base: '/app/',
  plugins: [react()],
  // index.html 是聊天，site.html 是官网首页
  build: { outDir: '../server/dist/web/app', emptyOutDir: true, rollupOptions: { input: ['index.html', 'site.html'] } },
  server: {
    port: 5188,
    strictPort: true,
    proxy: { '/api': { target: server, ws: true }, '^/(?!app/)': server },
  },
})
