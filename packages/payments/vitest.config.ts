import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['__tests__/**/*.test.ts'],
    // Type-level tests (*.test-d.ts) run through tsc as part of `vitest run`.
    typecheck: { enabled: true, include: ['__tests__/**/*.test-d.ts'], tsconfig: './tsconfig.test.json' },
  },
});
