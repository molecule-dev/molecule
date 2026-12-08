import { createDatabasePool, createProvider } from '@molecule/api-database-d1'
import { setProvider } from '@molecule/api-scheduler'
import { createProvider as createScheduler } from '@molecule/api-scheduler-cloudflare'

import { createConformanceApi } from './api.mjs'

let boot

/** Bonds the local Worker API once per isolate. */
function initialize(env) {
  boot ??= createConformanceApi({
    pool: createDatabasePool({ database: env.DB }),
    store: createProvider({ database: env.DB }),
    jwtSecret: env.JWT_SECRET,
    cookieSecret: env.COOKIE_SECRET,
    encryptionKey: env.ENCRYPTION_KEY,
  })
  return boot
}

export default {
  async fetch(request, env) {
    return (await initialize(env)).fetch(request)
  },
  scheduled(_event, env, ctx) {
    const scheduler = createScheduler()
    setProvider(scheduler)
    scheduler.schedule({
      name: 'conformance',
      intervalMs: 60_000,
      async handler() {
        await env.DB.prepare('INSERT INTO hono_jobs (id) VALUES (?)').bind('hono-cron').run()
      },
    })
    scheduler.start()
    ctx.waitUntil(scheduler.runDueTasks())
  },
}
