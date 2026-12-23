import { defineConfig } from 'vitest/config'

// 每个测试文件各用一个新建的数据库，可以并行
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 30_000 } })
