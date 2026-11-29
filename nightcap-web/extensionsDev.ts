import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

// The dev servers: /app/extensions/livetv.js from the extension file built here (npm run build:extension),
// as the server gives it from its extensions bundle; none built: the server's own (the dev proxy), as the
// apps get it. Builds never take anything from it: the apps load the file from their server as they run.
const built = fileURLToPath(new URL('./dist-extension/web/livetv.js', import.meta.url))

export function extensionsDev(): Plugin {
  return {
    name: 'nightcap-extensions-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/app/extensions/livetv.js', (_req, res, next) => {
        if (!existsSync(built)) return next()
        res.setHeader('Content-Type', 'text/javascript')
        res.setHeader('Cache-Control', 'no-store')
        res.end(readFileSync(built))
      })
    },
  }
}
