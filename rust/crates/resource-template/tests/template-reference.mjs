import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function verify() {
  const entry = pathToFileURL(process.argv[2])
  const { routes, requestHandlerMap, substituteString } = await import(entry)
  assert.equal(
    substituteString('{{\uFEFFname}} {{\u0085name}} {{small}} {{large}}', {
      name: 'Rust {{next}}',
      small: 1e-7,
      large: 1e21,
    }),
    'Rust {{next}} {{\u0085name}} 1e-7 1e+21',
  )
  const express = createRequire(entry)('express')
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', entry))
  const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(endpoint).pathname.startsWith('/rust-'))
  const resourceType = `rust-template-${randomUUID()}`
  const actors = { owner: randomUUID(), other: randomUUID() }
  const pool = createPool({ connectionString: endpoint })
  let server
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(
      await readFile(new URL('../src/__setup__/resource-templates.sql', entry), 'utf8'),
    )

    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = actors[req.header('x-rust-template-actor')]
      if (actor) res.locals.session = { userId: actor }
      next()
    })
    for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const root = '/resource-templates'
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', actor = 'owner', body) {
      const reply = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-template-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return { status: reply.status, body: reply.status === 204 ? null : await reply.json() }
    }

    assert.equal((await call(root, 'GET', 'anonymous')).status, 401)
    const input = {
      resourceType,
      slug: 'rust-private',
      name: 'Rust private',
      description: 'Initial',
      snapshot: {
        value: 'Hello {{label}} {{missing}} {{missing}}',
        array: [false, 3, '{{optional}}'],
      },
      variables: [
        { name: 'label', defaultValue: 'Rust' },
        { name: 'optional', defaultValue: null },
        { name: 'required', required: true },
      ],
      tags: ['rust-blue', 'rust,compound'],
    }
    const invalid = await call(root, 'POST', 'owner', { ...input, slug: 'Invalid' })
    assert.deepEqual(
      [invalid.status, invalid.body.errorKey],
      [400, 'template.error.validationFailed'],
    )
    const created = await call(root, 'POST', 'owner', { ...input, createdBy: actors.other })
    assert.equal(created.status, 201)
    assert.equal(created.body.createdBy, actors.owner)
    assert.equal(created.body.version, 1)
    assert.equal((await call(root, 'POST', 'owner', input)).status, 409)
    const path = `${root}/${created.body.id}`
    assert.equal((await call(path, 'GET', 'other')).status, 404)
    assert.equal((await call(`${path}/instantiate`, 'POST', 'other')).status, 404)
    assert.equal((await call(path, 'PATCH', 'other', { name: 'rust-forbidden' })).status, 403)
    const rendered = await call(`${path}/instantiate`, 'POST')
    assert.equal(rendered.status, 200)
    assert.deepEqual(rendered.body, {
      payload: { value: 'Hello Rust {{missing}} {{missing}}', array: [false, 3, ''] },
      resolvedVariables: { label: 'Rust', optional: null },
      missingVariables: ['missing', 'required'],
    })
    const update = await call(path, 'PATCH', 'owner', { description: null })
    assert.equal(update.status, 200)
    assert.equal(update.body.version, 2)
    assert.equal(update.body.description, null)
    assert.equal((await call(path, 'PATCH', 'owner', {})).body.version, 2)
    const publicTemplate = await call(root, 'POST', 'owner', {
      resourceType,
      slug: 'rust-public',
      name: 'Rust public',
      snapshot: { value: '{{exported}}' },
      tags: ['rust-blue'],
      isPublic: true,
    })
    assert.equal(publicTemplate.status, 201)
    assert.equal((await call(`${root}/${publicTemplate.body.id}`, 'GET', 'other')).status, 200)
    assert.equal(
      (await call(`${root}?resourceType=${resourceType}&createdBy=${actors.owner}`, 'GET', 'other'))
        .body.total,
      1,
    )
    for (const [query, total, limit, offset] of [
      ['tags=rust%2Ccompound&tags=rust-other', 1, 50, 0],
      ['tags=rust%2Ccompound', 0, 50, 0],
      ['tags=%EF%BB%BFrust-blue', 2, 50, 0],
      ['publicOnly=true&publicOnly=1', 2, 50, 0],
      ['publicOnly=1&limit=2tail&limit=4&offset=1&offset=0', 1, 2, 1],
    ]) {
      const page = await call(`${root}?resourceType=${resourceType}&${query}`)
      assert.equal(page.status, 200)
      assert.deepEqual([page.body.total, page.body.limit, page.body.offset], [total, limit, offset])
    }
    assert.equal((await call(path, 'DELETE', 'other')).status, 403)
    assert.equal((await call(path, 'DELETE')).status, 204)
    assert.equal((await call(path)).status, 404)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      if (server)
        await pool.query('DELETE FROM "resource-templates" WHERE "resourceType" = $1', [
          resourceType,
        ])
    } finally {
      await pool.end()
    }
  }
}

try {
  await verify()
  process.stdout.write('Published resource templates lifecycle and query contract passed\n')
} catch {
  process.stderr.write('Published resource templates lifecycle or query contract failed\n')
  process.exitCode = 1
}
