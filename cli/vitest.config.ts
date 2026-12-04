import { defineConfig } from 'vitest/config';

// The .js tests in test/ run on node:test (npm test runs both); vitest only picks up the .ts tests.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
