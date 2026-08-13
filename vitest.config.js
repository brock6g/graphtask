import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 15000,
    hookTimeout: 30000,
    setupFiles: ['./tests/setup.js'],
    sequence: { concurrent: false },
    // tests/setup.js drops/creates one shared graphtask_test database, so
    // test files must never run in parallel or their TRUNCATE/schema setup
    // races (file-parallel default breaks the suite on multi-core hosts).
    fileParallelism: false,
  },
});
