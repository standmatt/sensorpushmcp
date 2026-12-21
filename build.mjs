// Bundles the server into dist/ with esbuild (same approach as MatCreator).
// Runtime `dependencies` (fastify, better-sqlite3) stay external, so the image
// only needs `npm ci --omit=dev`. Everything else, including the MCP SDK and
// zod (devDependencies), is inlined and tree-shaken: the SDK's own dependency
// tree (express, hono, ...) never has to be installed on the 1 GB VM.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

await build({
  entryPoints: ['src/index.ts', 'src/import-cli.ts'],
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: Object.keys(pkg.dependencies ?? {}),
  // Bundled CommonJS code may call require(); give ESM output one.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'info',
});
