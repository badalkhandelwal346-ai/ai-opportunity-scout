import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    testTimeout: 60000,
    hookTimeout: 60000,
    include: ['tests/integration/**/*.integration.test.ts'],
    fileParallelism: false,
    sequence: {
      concurrent: false,
    },
    clearMocks: true,
    restoreMocks: true,
  },
});
