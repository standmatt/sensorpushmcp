import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Tests inject an in-memory database; DATABASE_PATH is a safety net.
    env: { VITEST: 'true', DATABASE_PATH: ':memory:' },
  },
});
