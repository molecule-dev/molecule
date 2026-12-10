import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , module, fixturesPath, bundle] = process.argv
const { buildMockFixtureSet, serializeFixtureSet } = await import(pathToFileURL(module).href)
const { createFixtureFetch } = await import(
  pathToFileURL(join(dirname(module), 'browser/index.js')).href
)
const rust = JSON.parse(await readFile(bundle, 'utf8'))
const published = serializeFixtureSet(
  buildMockFixtureSet({
    appType: 'rust-static',
    fixturesPath,
    logging: false,
  }),
)
assert.deepEqual(rust, published)

const fixtureFetch = createFixtureFetch(
  { fixtures: rust, now: () => new Date('2026-04-01T12:00:00Z') },
  () => {
    throw new Error('the static fixture attempted a network request')
  },
)
const accountPath = '/api/accounts'
assert.equal((await (await fixtureFetch('/api/users/me')).json()).id, 'rust-persona')
assert.equal((await (await fixtureFetch(accountPath)).json()).length, 2)
const creation = await fixtureFetch(accountPath, {
  method: 'POST',
  body: JSON.stringify({ name: 'Fixture account' }),
})
assert.equal(creation.status, 201)
const created = await creation.json()
const detailPath = `${accountPath}/${created.id}`
assert.equal((await (await fixtureFetch(detailPath)).json()).name, 'Fixture account')
const edit = await fixtureFetch(detailPath, {
  method: 'PATCH',
  body: JSON.stringify({ name: 'Updated account' }),
})
assert.equal((await edit.json()).name, 'Updated account')
assert.equal((await fixtureFetch(detailPath, { method: 'DELETE' })).status, 204)
assert.equal((await (await fixtureFetch(accountPath)).json()).length, 2)
await fixtureFetch('/api/auth/logout', { method: 'POST' })
assert.equal((await fixtureFetch('/api/users/me')).status, 401)
await fixtureFetch('/api/auth/login', { method: 'POST' })
assert.equal((await (await fixtureFetch('/api/users/me')).json()).id, 'rust-persona')

process.stdout.write(String(rust.endpoints.length))
