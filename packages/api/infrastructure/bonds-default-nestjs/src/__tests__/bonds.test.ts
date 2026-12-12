import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import type http from 'node:http'
import { URL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { createPool, createStore } from '@molecule/api-database-sqlite'
import { translateDdlToSqlite } from '@molecule/api-database-sqlite/utilities.js'
import { createServer, MoleculeBondService } from '@molecule/api-server-default-nestjs'

import { mountDefaultRoutes, setupDefaultBonds } from '../index.js'

async function loadResourceSchema(pool: ReturnType<typeof createPool>, resource: string) {
  const setupDir = new URL(`../../../../resources/${resource}/src/__setup__/`, import.meta.url)
  for (const file of (await readdir(setupDir)).sort()) {
    if (!file.endsWith('.sql')) continue
    const sql = translateDdlToSqlite(await readFile(new URL(file, setupDir), 'utf8'))
    for (const statement of sql.split(';')) {
      if (statement.trim()) await pool.query(statement)
    }
  }
}

describe('@molecule/api-bonds-default-nestjs', () => {
  // Boots NestJS + SQLite and runs 8 live scrypt/HTTP auth round-trips (3.9 s on CI).
  it(
    'supports full auth, HttpOnly cookie sessions, profile update, password change, devices, logout, and account deletion over live HTTP',
    { timeout: 30_000 },
    async () => {
      const pool = createPool({ path: ':memory:' })
      await loadResourceSchema(pool, 'user')
      await loadResourceSchema(pool, 'device')

      const jwtSecret = randomBytes(32).toString('hex')
      const cookieSecret = randomBytes(32).toString('hex')

      const app = await createServer({
        setup: () =>
          setupDefaultBonds({
            pool,
            store: createStore(pool),
            env: {
              JWT_HMAC_SECRET: jwtSecret,
              SESSION_SECRET: cookieSecret,
              NODE_ENV: 'test',
              APP_ORIGIN: 'https://app.example.test',
            },
          }),
        mount: mountDefaultRoutes,
      })

      expect(app.get(MoleculeBondService).isBonded('device')).toBe(true)

      await app.listen(0, '127.0.0.1')
      const httpServer = app.getHttpServer() as http.Server
      const addressInfo = httpServer.address()
      const port = typeof addressInfo === 'object' && addressInfo ? addressInfo.port : 0
      const address = `http://127.0.0.1:${port}`
      const api = `${address}/api`
      const slug = `nestjs-${randomUUID().slice(0, 8)}`
      const email = `${slug}@example.test`
      const password = `A1!${randomBytes(12).toString('hex')}`
      const newPassword = `B2@${randomBytes(12).toString('hex')}`

      try {
        // 1. Register user
        const signupRes = await fetch(`${api}/users`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, username: slug, password, name: 'NestJS User' }),
        })
        expect(signupRes.status).toBe(201)
        const signupBody = (await signupRes.json()) as {
          props?: { id: string; email: string }
          user?: { id: string; email: string }
        }
        const userId = signupBody.props?.id ?? signupBody.user?.id
        expect(userId).toBeTruthy()
        const setCookies = signupRes.headers.getSetCookie()
        const tokenCookie = setCookies.find((cookie) => cookie.startsWith('token='))
        expect(tokenCookie).toBeTruthy()
        expect(tokenCookie).toContain('HttpOnly')
        const cookieHeader = tokenCookie!.split(';')[0]

        // 2. Restore session via HttpOnly cookie
        const meRes = await fetch(`${api}/users/me`, { headers: { cookie: cookieHeader } })
        expect(meRes.status).toBe(200)
        const meBody = (await meRes.json()) as { props?: { id: string; email: string } }
        expect(meBody.props?.id).toBe(userId)
        expect(meBody.props?.email).toBe(email)

        // 3. Update profile
        const patchRes = await fetch(`${api}/users/${userId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: cookieHeader },
          body: JSON.stringify({ name: 'NestJS Updated' }),
        })
        expect(patchRes.status).toBe(200)
        const meAfterPatch = await fetch(`${api}/users/me`, { headers: { cookie: cookieHeader } })
        expect(((await meAfterPatch.json()) as { props?: { name?: string } }).props?.name).toBe(
          'NestJS Updated',
        )

        // 4. List devices
        const devicesRes = await fetch(`${api}/devices`, { headers: { cookie: cookieHeader } })
        expect(devicesRes.status).toBe(200)

        // 5. Update password
        const pwRes = await fetch(`${api}/users/${userId}/password`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: cookieHeader },
          body: JSON.stringify({ currentPassword: password, newPassword }),
        })
        expect(pwRes.status).toBe(200)

        // 6. Logout revokes session
        const logoutRes = await fetch(`${api}/users/logout`, {
          method: 'POST',
          headers: { cookie: cookieHeader },
        })
        expect(logoutRes.ok).toBe(true)
        const revokedMe = await fetch(`${api}/users/me`, { headers: { cookie: cookieHeader } })
        expect(revokedMe.status).toBe(401)

        // 7. Old password rejected, new password succeeds
        const oldLogin = await fetch(`${api}/users/log-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
        expect(oldLogin.status).toBe(403)

        const newLogin = await fetch(`${api}/users/log-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: newPassword }),
        })
        expect(newLogin.status).toBe(200)
        const freshCookie = newLogin.headers
          .getSetCookie()
          .find((cookie) => cookie.startsWith('token='))!
          .split(';')[0]

        // 8. Account deletion revokes session
        const delRes = await fetch(`${api}/users/${userId}`, {
          method: 'DELETE',
          headers: { cookie: freshCookie },
        })
        expect(delRes.ok).toBe(true)
        const afterDelete = await fetch(`${api}/users/me`, { headers: { cookie: freshCookie } })
        expect(afterDelete.status).toBe(401)
      } finally {
        await app.close()
        await pool.end()
      }
    },
  )

  it('requires JWT_HMAC_SECRET and paired pool/store arguments', () => {
    expect(() => setupDefaultBonds({ env: {} })).toThrow(
      'JWT_HMAC_SECRET is required for the NestJS API.',
    )
    const pool = createPool({ path: ':memory:' })
    expect(() =>
      setupDefaultBonds({
        pool,
        env: { JWT_HMAC_SECRET: randomBytes(32).toString('hex') },
      }),
    ).toThrow('Provide the database pool and store together.')
    void pool.end()
  })
})
