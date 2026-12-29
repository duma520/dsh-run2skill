import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    // 全量 134 个测试文件并行跑；重 IO 用例（256 条 staged 发布、临时目录事务）
    // 在负载下超过默认 5s/30s，放宽超时而不放宽任何断言。
    testTimeout: 120_000,
    hookTimeout: 60_000,
    server: {
      deps: {
        inline: ['@deepseek-ai/dsh-client-ui-primitives'],
      },
    },
  },
})
