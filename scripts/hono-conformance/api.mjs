import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-hono'
import { createProvider as createEncryption } from '@molecule/api-encryption-webcrypto'
import { mountTaskRoutes } from '@molecule/api-resource-task/mount.js'
import { createResourceRouter, createServer } from '@molecule/api-server-default-hono'

/**
 * Instantiates the same Hono API for every host in the runtime test.
 * @param options Database and host bindings.
 * @returns The HTTP application.
 */
export function createConformanceApi({ pool, store, jwtSecret, cookieSecret, encryptionKey }) {
  const encryption = createEncryption({ key: encryptionKey })
  return createServer({
    setup: () =>
      setupDefaultBonds({
        pool,
        store,
        env: {
          JWT_HMAC_SECRET: jwtSecret,
          SESSION_SECRET: cookieSecret,
          NODE_ENV: 'test',
          APP_ORIGIN: 'https://app.example.test',
        },
      }),
    mount(router) {
      mountDefaultRoutes(router)
      const tasks = createResourceRouter()
      mountTaskRoutes(tasks)
      router.app.route('/tasks', tasks.app)
      router.get('/conformance/signed-cookie', (_req, res) => {
        res.cookie('hono-proof', 'molecule', { signed: true, httpOnly: true, sameSite: 'lax' })
        res.status(204).end()
      })
      router.get('/conformance/read-signed-cookie', (req, res) => res.json(req.signedCookies))
      router.get('/conformance/unauthorized', (_req, _res, next) => next('Unauthorized.'))
      router.get('/conformance/error', (_req, _res, next) => next(new Error('Internal detail')))
      router.get('/conformance/crypto', async (_req, res) => {
        const sealed = await encryption.encrypt('molecule', 'hono')
        res.json({ value: await encryption.decrypt(sealed, 'hono') })
      })
      router.get('/conformance/binding', async (_req, res) => {
        const data = await pool.query(
          "SELECT $2 AS right_value, '$3' AS marker, $1 AS left_value",
          ['left', 'right'],
        )
        res.json(data.rows[0])
      })
      router.get('/conformance/jobs', async (_req, res) => {
        const rows = await pool.query('SELECT id FROM hono_jobs ORDER BY id')
        res.json(rows.rows)
      })
    },
  })
}
