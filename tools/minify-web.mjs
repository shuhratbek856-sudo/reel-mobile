// Copy src/main/assets -> build/generated/minifiedAssets and minify the web
// bundle (app.js / styles.css) in the COPY only. The readable source in
// src/main/assets is never mutated, so feature work stays normal.
//
// Wired into the Android build via the `minifyWebAssets` Gradle task, which
// runs before merge<Variant>Assets. Requires Node + `npm install` in tools/.
import { cpSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(root, 'app', 'src', 'main', 'assets');
const OUT = join(root, 'app', 'build', 'generated', 'minifiedAssets');

if (!existsSync(SRC)) {
  console.error('[minify-web] source assets not found:', SRC);
  process.exit(1);
}

rmSync(OUT, { recursive: true, force: true });
cpSync(SRC, OUT, { recursive: true });

const web = join(OUT, 'web');

async function minifyJs() {
  const p = join(web, 'app.js');
  if (!existsSync(p)) return;
  const code = readFileSync(p, 'utf8');
  const result = await transform(code, {
    minify: true,
    target: ['chrome90', 'es2020'],
    legalComments: 'none',
    // Classic script (no modules): transform-only minification keeps
    // top-level declarations global, preserving the Java evaluateJavascript
    // / window.* bridge contract (property names are never mangled).
  });
  writeFileSync(p, result.code);
  console.log(`[minify-web] app.js ${(code.length / 1024).toFixed(1)}KB -> ${(result.code.length / 1024).toFixed(1)}KB`);
}

async function minifyCss() {
  const p = join(web, 'styles.css');
  if (!existsSync(p)) return;
  const css = readFileSync(p, 'utf8');
  const result = await transform(css, { loader: 'css', minify: true, target: ['chrome90'] });
  writeFileSync(p, result.code);
  console.log(`[minify-web] styles.css ${(css.length / 1024).toFixed(1)}KB -> ${(result.code.length / 1024).toFixed(1)}KB`);
}

await minifyJs();
await minifyCss();
console.log('[minify-web] done ->', OUT);
