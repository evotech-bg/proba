import { defineConfig } from 'vitest/config'

// Server-side unit tests only (node, no app plugins): src/**/*.test.ts
export default defineConfig({
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
})
