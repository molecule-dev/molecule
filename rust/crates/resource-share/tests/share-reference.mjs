import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function verify() {
  const entry = pathToFileURL(process.argv[2])
  const resource = await import(entry)
  const { routes, requestHandlerMap, setShareAdminAuthorizer } = resource
  const express = createRequire(entry)('express')
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', entry))
  const { bond } = await import(new URL('../../api-bond/dist/index.js', entry))
  const { provider: limiter } = await import(
    new URL('../../api-rate-limit-memory/dist/index.js', entry)
  )
  limiter.configure({ max: 4, windowMs: 60_000, keyPrefix: 'rust-share' })
  bond('rate-limit', limiter)
  const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
  assert.ok(endpoint.pathname.startsWith('/rust-'))
  const schema = `rust-share-${randomUUID()}`
  const owner = randomUUID()
  const member = randomUUID()
  const outsider = randomUUID()
  const kind = 'rust-document'
  const id = `rust-document-${randomUUID()}`
  const target = { resourceType: kind, resourceId: id }
  const actors = {
    owner: { userId: owner },
    member: { userId: member, teamIds: ['rust-team'] },
    outsider: { userId: outsider },
  }
  const admin = createPool({ connectionString: endpoint.href })
  let pool, server
  let ownsSchema = false
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    ownsSchema = true
    endpoint.searchParams.set('options', `-c search_path="${schema}"`)
    pool = createPool({ connectionString: endpoint.href })
    setPool(pool)
    setStore(createStore(pool))
    for (const file of ['resource-shares.sql', 'resource-share-links.sql']) {
      await pool.query(await readFile(new URL(`../src/__setup__/${file}`, entry), 'utf8'))
    }

    const shares = '/resource-shares'
    const links = '/resource-share-links'
    const management = '/rust-management'
    const shareList = `${shares}/${kind}/${id}`
    const linkList = `${links}/${kind}/${id}`
    const role = `${shareList}/role`
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = actors[req.header('x-rust-share-actor')]
      if (actor) res.locals.session = actor
      next()
    })
    for (const route of routes) {
      const guards = (route.middlewares ?? []).map((guard) => requestHandlerMap[guard])
      app[route.method](route.path, ...guards, requestHandlerMap[route.handler])
    }
    app.post(`${management}${shares}`, resource.create)
    app.patch(`${management}${shares}/:id`, resource.update)
    app.delete(`${management}${shares}/:id`, resource.del)
    app.post(`${management}${links}`, resource.createLink)
    app.delete(`${management}${links}/:id`, resource.revokeLink)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', actor = 'owner', body) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-share-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return {
        status: response.status,
        cache: response.headers.get('cache-control'),
        body: response.headers.get('content-type')?.includes('application/json')
          ? await response.json()
          : null,
      }
    }

    const direct = { ...target, principalType: 'user', principalId: member, role: 'commenter' }
    assert.equal((await call(shares, 'POST', 'owner', direct)).status, 404)
    assert.equal((await call(`${management}${shares}`, 'POST', 'owner', direct)).status, 403)
    assert.equal((await call(shareList)).status, 403)
    assert.equal((await call(role, 'GET', 'anonymous')).status, 401)
    assert.deepEqual(await call(role, 'GET', 'member'), {
      status: 200,
      cache: 'no-store',
      body: { role: null },
    })

    setShareAdminAuthorizer(
      (resourceType, resourceId, userId) =>
        resourceType === kind && resourceId === id && userId === owner,
    )
    const grant = (data, actor = 'owner') => call(`${management}${shares}`, 'POST', actor, data)
    assert.equal((await grant(direct, 'outsider')).status, 403)
    const [first, duplicate] = await Promise.all([grant(direct), grant(direct)])
    assert.equal(first.status, 201)
    assert.equal(duplicate.status, 201)
    assert.equal(first.body.id, duplicate.body.id)
    assert.equal(first.body.grantedBy, owner)
    assert.deepEqual((await call(role, 'GET', 'member')).body, { role: 'commenter' })

    const team = await grant({
      ...target,
      principalType: 'team',
      principalId: 'rust-team',
      role: 'editor',
    })
    assert.equal(team.status, 201)
    assert.equal(
      (await grant({ ...target, principalType: 'public', principalId: '*', role: 'viewer' }))
        .status,
      201,
    )
    assert.deepEqual((await call(role, 'GET', 'member')).body, { role: 'editor' })
    assert.deepEqual((await call(role, 'GET', 'outsider')).body, { role: 'viewer' })
    assert.equal((await call(shareList, 'GET', 'member')).status, 403)
    const filtered = await call(`${shareList}?principalType=team&limit=1`)
    assert.equal(filtered.status, 200)
    assert.equal(filtered.cache, 'no-store')
    assert.equal(filtered.body.total, 1)
    assert.equal(filtered.body.data[0].id, team.body.id)
    const repeated = await call(
      `${shareList}?principalType=team&principalType=public&limit=1row&limit=5`,
    )
    assert.equal(repeated.status, 200)
    assert.deepEqual(
      [repeated.body.total, repeated.body.limit, repeated.body.data.length],
      [3, 1, 1],
    )
    assert.deepEqual((await call(`${shareList}?offset=9999999999999999`)).body, {
      data: [],
      total: 3,
      limit: 50,
      offset: 2147483647,
    })

    const expiresAt = '2000-01-01T00:00:00.000Z'
    const teamPath = `${management}${shares}/${team.body.id}`
    assert.equal((await call(teamPath, 'PATCH', 'owner', { expiresAt })).status, 200)
    assert.deepEqual((await call(role, 'GET', 'member')).body, { role: 'commenter' })
    const cleared = await call(teamPath, 'PATCH', 'owner', { expiresAt: null })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.expiresAt, null)
    const directPath = `${management}${shares}/${first.body.id}`
    assert.equal((await call(directPath, 'DELETE', 'member')).status, 403)
    assert.equal((await call(directPath, 'DELETE')).status, 204)

    const mint = (actor, expiresAt = null) =>
      call(`${management}${links}`, 'POST', actor, { ...target, role: 'viewer', expiresAt })
    assert.equal((await mint('member')).status, 403)
    const active = await mint('owner')
    assert.equal(active.status, 201)
    assert.match(active.body.slug, /^[a-f0-9]{32}$/)
    const resolve = (slug) => call(`${links}/resolve/${slug}`, 'GET', 'anonymous')
    assert.deepEqual(await resolve(active.body.slug), {
      status: 200,
      cache: 'no-store',
      body: active.body,
    })
    assert.deepEqual(await call(linkList), {
      status: 200,
      cache: 'no-store',
      body: { data: [active.body] },
    })
    assert.equal((await call(linkList, 'GET', 'outsider')).status, 403)
    const expired = await mint('owner', expiresAt)
    assert.equal(expired.status, 201)
    assert.equal((await resolve(expired.body.slug)).status, 404)
    assert.equal((await resolve('rust-unknown')).status, 404)
    const revoke = `${management}${links}/${active.body.id}`
    assert.equal((await call(revoke, 'DELETE', 'member')).status, 403)
    const revoked = await call(revoke, 'DELETE')
    assert.equal(revoked.status, 200)
    assert.ok(revoked.body.revokedAt)
    assert.equal((await call(revoke, 'DELETE')).body.revokedAt, revoked.body.revokedAt)
    assert.equal((await resolve(active.body.slug)).status, 404)
    const throttled = await resolve(active.body.slug)
    assert.equal(throttled.status, 429)
    assert.equal(throttled.cache, 'no-store')
    assert.equal(throttled.body.errorKey, 'rateLimit.error.tooManyRequests')
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool?.end()
    } finally {
      try {
        if (ownsSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        await admin.end()
      }
    }
  }
}

try {
  await verify()
  process.stdout.write(
    'Published share authorization, grants, pagination, and link lifecycle passed\n',
  )
} catch {
  process.stderr.write('Published share lifecycle or authorization contract failed\n')
  process.exitCode = 1
}
