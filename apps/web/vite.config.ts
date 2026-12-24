import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { draw } from './src/site/draw.ts'

/** 服务端在 /app/ 下提供构建结果。开发时除了界面本身，其余请求都转给本机的服务端 */
const server = process.env.AGENT_IM_SERVER || 'http://localhost:8787'

export default defineConfig({
  base: '/app/',
  plugins: [
    react(),
    // 官网上画的界面，在 Vite 处理图片之前填进 site.html
    { name: 'site-pictures', transformIndexHtml: { order: 'pre', handler: draw } },
  ],
  // index.html 是聊天，site.html 是官网首页
  build: {
    outDir: '../server/dist/web/app',
    emptyOutDir: true,
    rollupOptions: { input: ['index.html', 'site.html'] },
    // 官网上同一个 Bot 的图标出现很多次，写进页面会重复好多份
    assetsInlineLimit: (file) => (file.includes('/vendors/') ? false : undefined),
  },
  server: {
    port: 5188,
    strictPort: true,
    proxy: { '/api': { target: server, ws: true }, '^/(?!app/)': server },
  },
})
