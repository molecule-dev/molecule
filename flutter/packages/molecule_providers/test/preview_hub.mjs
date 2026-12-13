// Exercise the repository's real TypeScript hub and client in a loopback test.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
const root = new URL('../../../../packages/app/bonds/e2e/preview/src/', import.meta.url)
const require = createRequire(import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root.href)) {
      if (specifier === 'ws')
        return next(
          pathToFileURL(require.resolve('ws').replace(/index\.js$/, 'wrapper.mjs')).href,
          context,
        )
      if (specifier.startsWith('./') && specifier.endsWith('.js'))
        return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { attachE2EHub } = await import(new URL('server.ts', root))
const { E2E_PREVIEW_CLIENT_SCRIPT } = await import(new URL('client.ts', root))
hooks.deregister()
const server = createServer((req, res) => {
  if (req.url === '/preview.js') {
    res.setHeader('content-type', 'text/javascript')
    res.end(E2E_PREVIEW_CLIENT_SCRIPT)
  } else {
    res.setHeader('content-type', 'text/html')
    res.end(
      '<!doctype html><title>Fixture</title><script src="/preview.js"></script><button>Ready</button>',
    )
  }
})
const hub = attachE2EHub(server, { token: randomUUID(), consoleLog: null })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
process.stdout.write(JSON.stringify({ port: server.address().port, token: hub.token }) + '\n')
process.stdin.resume()
await once(process.stdin, 'end')
hub.close()
server.close()
