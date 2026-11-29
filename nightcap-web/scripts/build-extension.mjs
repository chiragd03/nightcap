// Builds the Live TV extension file: src/private/handler.ts (kept out of git), with everything it imports, as
// ONE self-contained, minified ES module for the browsers the apps run on (Chromium 68 and up), at
// dist-extension/web/livetv.js. That file goes in the server's extensions bundle as web/livetv.js; the server
// gives it at /app/extensions/livetv.js and the web and Samsung/LG apps load it as they run
// (src/livetvHandler.ts). It exports `handler` (src/privateHandler.d.ts).
//
// Says only where the file went, its size and its exports: never anything of its contents (a failure says
// its kind, not the bundler's words, which may quote the source).

import { existsSync, readFileSync, rmSync, statSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const entry = fileURLToPath(new URL('../src/private/handler.ts', import.meta.url))
const outDir = fileURLToPath(new URL('../dist-extension/web', import.meta.url))
const out = `${outDir}/livetv.js`

if (!existsSync(entry)) {
  console.error('No src/private/handler.ts here: there is no Live TV extension to build.')
  process.exit(1)
}

rmSync(outDir, { recursive: true, force: true })
try {
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: true,
      target: 'chrome68',
      minify: true,
      sourcemap: false,
      copyPublicDir: false,
      lib: { entry, formats: ['es'], fileName: () => 'livetv.js' },
      rolldownOptions: { output: { codeSplitting: false } },
      reportCompressedSize: false,
    },
  })
} catch (e) {
  console.error(`The extension didn't build (${e?.name ?? 'Error'}${e?.code ? `, ${e.code}` : ''}). Run vite on it by hand to see why.`)
  process.exit(1)
}

// One file, nothing else; its exports (names only), as the apps expect them.
const files = readdirSync(outDir)
if (files.length !== 1 || files[0] !== 'livetv.js') {
  console.error(`The extension built as ${files.length} files, not one: ${files.join(', ')}`)
  process.exit(1)
}
const text = readFileSync(out, 'utf8')
const names = [...text.matchAll(/export\s*\{([^}]*)\}/g)].flatMap(m => m[1].split(',').map(x => x.trim().split(/\s+as\s+/).pop()).filter(Boolean))
if (!names.includes('handler')) {
  console.error('The extension exports no handler: the apps would skip it.')
  process.exit(1)
}
console.log(`Built ${out.slice(root.length)} (${Math.round(statSync(out).size / 1024)} KB), exporting: ${names.join(', ')}`)
