import * as db from '@molecule/api-database'
import * as pg from '@molecule/api-database-postgresql'
import * as tags from '@molecule/api-resource-tag'
const pool = pg.createPool({
  connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL,
  ssl: false,
})
const connection = await pool.connect()
db.setPool(connection)
db.setStore(pg.createStore(connection))
await db.query('SET search_path TO pg_temp')
await db.query(
  'CREATE TEMP TABLE tags(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),name TEXT NOT NULL,slug TEXT UNIQUE,color TEXT,description TEXT,"createdAt" TIMESTAMPTZ DEFAULT now(),"updatedAt" TIMESTAMPTZ DEFAULT now())',
)
await db.query(
  'CREATE TEMP TABLE resource_tags(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),"tagId" UUID REFERENCES tags(id) ON DELETE CASCADE,"resourceType" TEXT,"resourceId" TEXT,"createdAt" TIMESTAMPTZ DEFAULT now(), UNIQUE("tagId","resourceType","resourceId"))',
)
const events = []
tags.registerTagOwnershipResolver(
  'post',
  (ctx) => ctx.userId === 'editor' && ctx.resourceId === 'own',
)
tags.registerTagOwnershipResolver('broken', () => {
  throw new Error('test resolver')
})
const admin = 'admin',
  owner = 'editor',
  anon = null
async function call(handler, actor = anon, body = {}, params = {}, query = {}) {
  const req = { body, params, query }
  const res = {
    locals: { session: { userId: actor, permissions: actor === admin ? ['tag:manage'] : [] } },
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    json(data) {
      events.push({ handler, actor, body, params, query, status: this.code, data })
    },
    end() {
      this.json(null)
    },
  }
  await tags[handler](req, res)
  return events.at(-1).data
}
const missing = '00000000-0000-4000-8000-000000000000'
const own = { resourceType: 'post', resourceId: 'own' }
for (const actor of [anon, owner, admin]) {
  await call('create', actor, {})
  await call('update', actor, { name: 'new' }, { id: missing })
  await call('del', actor, {}, { id: missing })
}
for (const name of ['  ', '!!!']) await call('create', admin, { name })
const { id, slug } = await call('create', admin, {
  name: '  Ruby  ',
  color: 'red',
  description: 'Language',
})
await call('create', admin, { name: 'Ruby' })
await call('create', admin, { name: 'API' })
await call('read', anon, {}, { id })
await call('read', anon, {}, { id: missing })
await call('update', admin, { name: 'Ruby on Rails', color: null, slug: 'ignore' }, { id })
await call('list')
for (const actor of [anon, admin, owner]) await call('addTag', actor, { tagId: id }, own)
for (const resourceType of ['unknown', 'broken'])
  await call('addTag', owner, { tagId: id }, { ...own, resourceType })
await call('addTag', owner, {}, own)
await call('addTag', owner, { tagId: missing }, own)
await call('addTag', owner, { tagId: id }, own)
await call('popular')
await call('popular', anon, {}, {}, { limit: '-1' })
await call('getBySlug', anon, {}, { slug })
await call('getBySlug', anon, {}, { slug }, { resourceType: 'other' })
await call('getBySlug', anon, {}, { slug: 'unknown' })
for (const actor of [anon, admin, owner, owner])
  await call('removeTag', actor, {}, { ...own, tagId: id })
await call('addTag', owner, { tagId: id }, own)
await call('del', admin, {}, { id })
await call('removeTag', owner, {}, { ...own, tagId: id })
await call('list')
console.log(JSON.stringify(events))
connection.release()
await pool.end()
