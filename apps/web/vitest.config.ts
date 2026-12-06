import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tsconfigPaths from 'vite-tsconfig-paths';
import path from 'node:path';

/** `lint-and-test` in ci.yml: every package's tests at once in one pod (see `testTimeout`). */
const SHARED_POD_TEST_LOAD = process.env.EW_TEST_SKIP_LINEAR_TIME_GROWTH === '1';

/**
 * Vitest configuration for the apps/web unit-test suite.
 *
 * Scope: pure-function helpers, custom hooks, and React component logic
 * that doesn't need a real Next.js runtime. Anything that depends on the
 * Next router or server actions belongs in the Playwright e2e suite at
 * `e2e/` instead.
 *
 * The Playwright runner ignores `.unit.spec.ts(x)` files (see
 * `playwright.config.ts > testIgnore`) so the two suites are fully
 * separated by file extension.
 */
export default defineConfig({
    plugins: [react(), tsconfigPaths()],
    resolve: {
        // `server-only` is a Next.js-provided guard module that doesn't
        // resolve outside the Next runtime. Alias it to a no-op shim so
        // unit specs can import server-side modules (e.g. `lib/auth/crypto.ts`).
        alias: {
            'server-only': path.resolve(__dirname, './vitest.server-only.shim.ts'),
        },
    },
    test: {
        // CI-load resilience: unit specs doing cold `await import()` /
        // vi.resetModules() or real file parsing can drift past vitest's 5s
        // default under the concurrent turbo test load. 30000ms by default, the
        // value the packages/tasks + api jest configs use. 120000ms in
        // `lint-and-test`, where every package's tests share one pod at once:
        // there a cold import of a whole client module took over 30 s (main
        // `c38a0cd`, 2026-12-04: `chip-values.unit.spec.ts` at 30158ms, in a
        // 1,581 s web run that spent 49% in environment setup). That step is
        // the one that sets EW_TEST_SKIP_LINEAR_TIME_GROWTH=1 (ci.yml), and
        // turbo.json lists it under `test.env`, so turbo's strict env mode
        // passes it; `CI` is not listed there. A hang still fails, after 2
        // minutes.
        testTimeout: SHARED_POD_TEST_LOAD ? 120_000 : 30_000,
        hookTimeout: SHARED_POD_TEST_LOAD ? 120_000 : 30_000,
        environment: 'jsdom',
        // Node 25+ defines its own `localStorage` global (an accessor that is
        // `undefined` without `--localstorage-file`). It shadows the jsdom
        // `localStorage` this suite runs against, so every spec that touches
        // storage throws "Cannot read properties of undefined". Turning Node's
        // Web Storage off in the worker leaves jsdom's in place; the flag is
        // also accepted (as a no-op default) by Node 22.
        execArgv: ['--no-experimental-webstorage'],
        globals: true,
        include: ['src/**/*.unit.spec.{ts,tsx}'],
        setupFiles: ['./vitest.setup.ts'],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html'],
            include: ['src/**/*.{ts,tsx}'],
            exclude: ['src/**/*.unit.spec.{ts,tsx}'],
        },
    },
});
