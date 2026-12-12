import { setProvider } from '@molecule/api-search'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createWikiPageRouter } from '@molecule/api-resource-wiki-page'
import { replay } from './resource-server.mjs'
const router = express.Router()
router.use('/pages', createWikiPageRouter())
const sql = readFileSync(
  new URL(
    '../../../packages/api/resources/wiki-page/src/__setup__/wiki_pages.sql',
    import.meta.url,
  ),
  'utf8',
).replaceAll('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE')
const search = []
setProvider({
  createIndex: (...args) => search.push(['create_index', ...args]),
  index: (...args) => search.push(['index', ...args]),
  delete: (...args) => search.push(['delete', ...args]),
})
await replay(router, [sql], async (call, users, db) => {
  const space = randomUUID(),
    shared = randomUUID()
  await db.query(
    "INSERT INTO wiki_spaces(id,owner_id,name,slug,is_public) VALUES ($1,$3,'Private','a',false),($2,$3,'Public','b',true)",
    [space, shared, users.owner],
  )
  const sample = { space_id: space, title: 'Café Guide', owner_id: users.other }
  const create = (body, actor) => call('POST', '/pages', body, actor)
  await call('GET', '/pages', {}, 'anon')
  await create(sample, 'anon')
  await call('GET', '/pages')
  await call('GET', '/pages?space_id=no&is_published=na')
  await create({})
  await create({ ...sample, slug: 'Bad-', position: 1.2, is_published: 1 })
  await create({ ...sample, space_id: shared }, 'other')
  const root = await create(sample)
  await create(sample)
  const pub = await create({ ...sample, space_id: shared })
  const child = await create({
    ...sample,
    parent_id: root.id,
    title: 'Read',
    is_published: true,
    position: -2,
  })
  const leaf = await create({ ...sample, parent_id: child.id, slug: 'leaf', body: 'body' })
  await create({ ...sample, slug: 'other', parent_id: pub.id })
  for (const query of [
    '',
    '&parent_id=' + root.id,
    '&is_published=true',
    '&is_published=false',
    '&q=missing',
  ])
    await call('GET', '/pages?space_id=' + space + query)
  for (const actor of ['other', 'owner']) {
    for (const row of [root, pub]) {
      await call('GET', '/pages?space_id=' + row.space_id, {}, actor)
      for (const path of [
        '/pages/' + row.id,
        '/pages/' + row.id + '/breadcrumbs',
        '/pages/by-slug/' + row.space_id + '/' + row.slug,
      ])
        await call('GET', path, {}, actor)
      if (actor === 'other') {
        await call('PUT', '/pages/' + row.id, { title: 'deny' }, actor)
        await call('DELETE', '/pages/' + row.id, {}, actor)
      }
    }
  }
  await call('GET', '/pages/' + leaf.id + '/breadcrumbs')
  for (const patch of [
    { parent_id: root.id },
    { parent_id: leaf.id },
    { slug: 'leaf' },
    { slug: 'new', title: 'New', space_id: shared },
    { parent_id: pub.id },
  ])
    await call('PUT', '/pages/' + root.id, patch)
  await call('PUT', '/pages/' + leaf.id, { parent_id: null })
  await call('DELETE', '/pages/' + root.id)
  for (const row of [root, child, leaf, pub]) await call('GET', '/pages/' + row.id)
  return search
})
