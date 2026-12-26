import { defineConfig } from 'electron-vite'

// 默认连本机的开发服务，打包给别人用时要指定站点地址
const server = process.env.VITE_DESKTOP_SERVER || 'http://localhost:8787'

export default defineConfig({
  main: {
    define: {
      'import.meta.env.VITE_DESKTOP_SERVER': JSON.stringify(server),
      // 测试版：界面用本地的，见 src/main/local-ui.ts
      'import.meta.env.VITE_LOCAL_UI': JSON.stringify(!!process.env.VITE_LOCAL_UI),
    },
    build: { rollupOptions: { input: 'src/main/index.ts' } },
  },
  // 沙箱里的预加载脚本只能是单个 CommonJS 文件
  preload: { build: { rollupOptions: { input: ['src/preload/index.ts', 'src/preload/site.ts'], output: { format: 'cjs', entryFileNames: '[name].cjs' } } } },
})
