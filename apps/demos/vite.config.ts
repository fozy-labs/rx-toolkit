import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import mdx from '@mdx-js/rollup';
import tailwindcss from '@tailwindcss/vite';

const librarySrc = fileURLToPath(new URL('../../src', import.meta.url));

// The demos run the library from its sources, matching `tsconfig.json`. Both
// public entries must map there: a `/react` import resolved from `dist` would
// load a second copy of the library next to the source one.
// `@/` is the library's own path alias.
const alias = [
    { find: /^@fozy-labs\/rx-toolkit$/, replacement: `${librarySrc}/index.ts` },
    { find: /^@fozy-labs\/rx-toolkit\/react$/, replacement: `${librarySrc}/react.ts` },
    { find: /^@\//, replacement: `${librarySrc}/` },
];

// The library sources live outside this project; their `react` / `rxjs`
// imports would otherwise resolve to the repository root's own
// copies (two React runtimes).
const dedupe = ["react", "react-dom", "rxjs"];

export default defineConfig({
    resolve: { alias, dedupe },
    plugins: [
        { enforce: 'pre', ...mdx() },
        react(),
        tailwindcss(),
    ],
    server: {
        port: 3000,
    },
    assetsInclude: ['**/*.tsx?raw'],
});
