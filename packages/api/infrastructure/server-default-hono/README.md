# @molecule/api-server-default-hono

Hono Fetch server and adapter for Molecule resource handlers. The server
mounts resources under `/api` and exposes `/health`. Middleware and routes
use the same Molecule request and response types as the Express server.

```ts
import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-hono'
import { createServer } from '@molecule/api-server-default-hono'

const app = await createServer({
  setup: () => setupDefaultBonds({ pool, store, env }),
  mount: mountDefaultRoutes,
  production: env.NODE_ENV === 'production',
})
```

Pass `app.fetch` to `Bun.serve`, `Deno.serve`, a Workers fetch handler, or
`@hono/node-server`. The app accepts its database and secrets in setup.
Choose an explicit database provider for the target runtime, including
`@molecule/api-database-d1` with the Worker's D1 binding.

Call `router.get(path, handler)` and the other HTTP methods with the output
from `createRequestHandler()` or the resource's handler map. Use
`router.app` for native Hono routes. Register raw-body webhooks with
`beforeBodyParser` and verify their signatures against the original request.

See the [runtime matrix and conformance suite](../../EDGE_COMPATIBILITY.md) for
package compatibility and test coverage.
