import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

export default defineFleetConfig({
  include: ['tests/**/*.test.ts'],
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // index.ts is the stdio bootstrap; server-boot.test.ts covers it by
      // spawning the real artifacts, which v8 coverage cannot attribute.
      exclude: ['src/index.ts'],
      thresholds: { statements: 90, branches: 90, functions: 90, lines: 90 },
    },
  },
});
