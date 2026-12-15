import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'index': 'src/index.ts',
    'core/index': 'src/core/index.ts',
    'types/index': 'src/types/index.ts',
    'providers/interfaces/index': 'src/providers/interfaces/index.ts',
    'repository/interfaces/index': 'src/repository/interfaces/index.ts',
    'services/index': 'src/services/index.ts',
    'config/index': 'src/config/index.ts',
    'utils/index': 'src/utils/index.ts',
    'factory': 'src/factory.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  // Shared modules go into shared chunks, so the entries (root, /utils, /factory, ...) of one
  // format share one copy of the code and class identity. Process-wide state lives in
  // src/shared-state.ts, which the ESM and CJS builds also share. tsup splits cjs too.
  splitting: true,
});
