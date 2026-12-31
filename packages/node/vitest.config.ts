import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: {
    __INBROWSER_NATIVE_AWAIT__: false,
  },
  test: {
    include: ['tests/unit/**/*.unit.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      reporter: ['text-summary', 'lcov', 'json-summary'],
      reportsDirectory: './coverage',
    },
  },
});
