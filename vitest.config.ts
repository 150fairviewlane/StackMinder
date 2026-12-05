import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Database tests share one local Postgres, so run files one at a time.
    fileParallelism: false,
    testTimeout: 30000,
    globalSetup: ['tests/helpers/global-setup.ts'],
    hookTimeout: 60000,
  },
});
