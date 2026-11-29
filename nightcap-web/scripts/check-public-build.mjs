// Checks the web app's and the Samsung/LG app's builds take nothing from src/private: every module in every
// chunk (by its path only), and the extension's URL loaded as it runs, never bundled. Each pass is built from
// its own app's root and checked to hold that app. Builds into a scratch folder (the real dist is left as it
// is); says only the counts, and a private module's path if one got in. src/private is only looked for (its
// real path, should it be a link), never opened.

import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const slash = p => p.replace(/\\/g, '/')
const privateDir = join(root, 'src', 'private')
// (Where src/private really is, if it's there: a link elsewhere is caught too.)
const privatePaths = [slash(privateDir), ...(existsSync(privateDir) ? [slash(realpathSync(privateDir))] : [])].map(p => p + '/')
const scratch = mkdtempSync(join(tmpdir(), 'nightcap-public-'))
let bad = 0
try {
  // [name, its root (as its config has it), its config, a path only that app's own code is under]
  for (const [name, appRoot, configFile, own] of [
    ['web', root, 'vite.config.ts', 'src/screens/'],
    ['tv', join(root, 'tv'), 'vite.tv.config.ts', 'tv/src/'],
  ]) {
    const modules = new Set()
    let dynamicExtension = false
    await build({
      root: appRoot, configFile: join(root, configFile), logLevel: 'silent',
      build: { outDir: join(scratch, name), emptyOutDir: true },
      plugins: [{
        name: 'nightcap-check-public',
        generateBundle(_o, bundle) {
          for (const c of Object.values(bundle)) {
            if (c.type !== 'chunk') continue
            for (const id of c.moduleIds ?? Object.keys(c.modules ?? {})) modules.add(id)
            if (c.dynamicImports?.some(x => x.includes('extensions'))) dynamicExtension = true
          }
        },
      }],
    })
    const paths = [...modules].map(slash)
    // (The check sees module paths at all: the loader itself is there; and it's this app that was built.)
    if (!paths.some(p => p.endsWith('/src/livetvHandler.ts'))) { bad++; console.error(`${name}: no module paths seen`) }
    const ownCount = paths.filter(p => p.startsWith(`${slash(root)}/${own}`)).length
    if (!ownCount) { bad++; console.error(`${name}: none of its own modules (${own}) in the build: another app was built`) }
    const priv = paths.filter(p => p.includes('/src/private/') || privatePaths.some(d => p.startsWith(d)))
    if (priv.length) { bad++; console.error(`${name}: private modules in the build: ${priv.map(p => p.slice(root.length)).join(', ')}`) }
    if (dynamicExtension) { bad++; console.error(`${name}: the extension was bundled instead of loaded as it runs`) }
    console.log(`${name}: ${modules.size} modules (${ownCount} under ${own}), none from src/private`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
process.exit(bad ? 1 : 0)
