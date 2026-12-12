import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function checkPublishedArticle(fixture, dialect) {
  assert.ok(dialect === 'sqlite' || dialect === 'postgresql')
  const published = pathToFileURL(join(fixture, 'node_modules/@molecule/api-resource-article/'))
  const packageJson = new URL('package.json', published)
  const source = new URL('src/scaffold-router.ts', published)
  const runnable = join(fixture, 'article-scaffold.mts')
  assert.equal(JSON.parse(await readFile(packageJson, 'utf8')).version, '1.10.1')
  // Node strips types outside node_modules. Preserve the published source byte for byte.
  await copyFile(source, runnable)
  const { default: router } = await import(pathToFileURL(runnable))
  const express = createRequire(packageJson)('express')
  const { bond } = await import(new URL('../api-bond/dist/index.js', published))
  const { setPool, setStore } = await import(new URL('../api-database/dist/index.js', published))
  const { setProvider: setSearch } = await import(new URL('../api-search/dist/index.js', published))
  const { createMigrator, createPool, createStore } = await import(
    new URL(`../api-database-${dialect}/dist/index.js`, published)
  )

  const title = `rust-article-${randomUUID()}`
  let directory, admin, pool, server
  let ownsSchema = false
  try {
    const names = ['articles.sql', 'articles_status.sql', 'articles_position.sql']
    if (dialect === 'sqlite') {
      directory = await mkdtemp(join(tmpdir(), 'rust-article-scaffold-'))
      const migrations = join(directory, 'migrations')
      await mkdir(migrations)
      for (const [index, name] of names.entries()) {
        await copyFile(
          new URL(`src/__setup__/${name}`, published),
          join(migrations, `${index}-${name}`),
        )
      }
      const path = join(directory, 'rust-article.db')
      process.env.SQLITE_PATH = path
      await createMigrator(migrations)()
      pool = createPool({ path })
    } else {
      const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
      assert.ok(endpoint.pathname.startsWith('/rust-'))
      admin = createPool({ connectionString: endpoint.href })
      await admin.query(`CREATE SCHEMA "${title}"`)
      ownsSchema = true
      endpoint.searchParams.set('options', `-c search_path="${title}"`)
      pool = createPool({ connectionString: endpoint.href })
      for (const name of names) {
        await pool.query(await readFile(new URL(`src/__setup__/${name}`, published), 'utf8'))
      }
    }
    setPool(pool)
    setStore(createStore(pool))
    const indexed = new Map()
    let searchCalls = 0
    setSearch({
      async createIndex(name, schema) {
        assert.equal(name, 'articles')
        const fields = ['title', 'description', 'body', 'tagList']
        assert.deepEqual(schema.searchableFields, fields)
        assert.deepEqual(schema.fields, Object.fromEntries(fields.map((field) => [field, 'text'])))
      },
      async index(name, id, document) {
        assert.equal(name, 'articles')
        indexed.set(id, document)
      },
      async search(name, { text, page, perPage }) {
        assert.equal(name, 'articles')
        assert.equal(page, 1)
        assert.equal(perPage, 1_000)
        searchCalls++
        const hits = [...indexed]
          .filter(([, document]) =>
            JSON.stringify(document).toLowerCase().includes(text.toLowerCase()),
          )
          .map(([id, document]) => ({ id, document, score: 1 }))
        return { hits, total: hits.length }
      },
      async delete(name, id) {
        assert.equal(name, 'articles')
        indexed.delete(id)
      },
    })
    const owner = randomUUID()
    const reader = randomUUID()
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = req.get('x-rust-article-fixture-actor')
      if (actor === owner || actor === reader) res.locals.session = { userId: actor }
      next()
    })
    app.use(router)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')

    async function send(path, method, actor, body) {
      const headers = {}
      if (actor) headers['x-rust-article-fixture-actor'] = actor
      if (body) headers['content-type'] = 'application/json'
      return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method,
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(2500),
      })
    }

    async function call(path, method, actor, body) {
      const reply = await send(path, method, actor, body)
      return [reply.status, reply.status === 204 ? null : await reply.json()]
    }

    const [created, draft] = await call('/articles', 'POST', owner, {
      title,
      body: 'Draft text',
      status: 'draft',
      metadata: [],
    })
    assert.equal(created, 201)
    assert.equal(draft.slug, title)
    assert.equal(draft.status, 'draft')
    assert.equal('metadata' in draft, false)
    assert.deepEqual(indexed.get(draft.id), {
      title,
      description: '',
      body: 'Draft text',
      tagList: [],
    })
    const path = `/articles/${title}`
    assert.deepEqual(await call('/articles?status=wrong', 'GET'), [
      400,
      {
        error: ': Invalid option: expected one of "draft"|"published"|"all"',
        errorKey: 'article.error.validationFailed',
      },
    ])
    for (const status of ['draft', 'all']) {
      const list = `/articles?status=${status}&authorId=${owner}`
      assert.deepEqual(await call(list, 'GET'), [
        401,
        {
          error: 'Unauthorized.',
          errorKey: 'resource.error.unauthorized',
        },
      ])
      assert.deepEqual(await call(list, 'GET', reader), [
        403,
        {
          error: 'Only the author can view draft articles',
          errorKey: 'article.error.notAuthor',
        },
      ])
      const [ok, own] = await call(list, 'GET', owner)
      assert.equal(ok, 200)
      assert.deepEqual(
        own.data.map(({ id }) => id),
        [draft.id],
      )
    }
    const repeatedStatus = `/articles?status=draft&status=all&authorId=${owner}`
    for (const viewer of [undefined, owner]) {
      const [status, page] = await call(repeatedStatus, 'GET', viewer)
      assert.equal(status, 200)
      assert.ok(page.data.every(({ id }) => id !== draft.id))
    }
    const repeatedAuthor = `/articles?status=%EF%BB%BFdraft&authorId=${owner}&authorId=${reader}&author=${owner}`
    const [ownStatus, ownPage] = await call(repeatedAuthor, 'GET', owner)
    assert.equal(ownStatus, 200)
    assert.deepEqual(
      ownPage.data.map(({ id }) => id),
      [draft.id],
    )
    const [pageStatus, page] = await call(
      '/articles?limit=%EF%BB%BF2extra&limit=10&offset=1extra&offset=0',
      'GET',
    )
    assert.equal(pageStatus, 200)
    assert.deepEqual([page.limit, page.offset], [2, 1])
    const search = '/articles?q=Draft'
    const [, anonymousSearch] = await call(search, 'GET')
    assert.equal(anonymousSearch.total, 0)
    const [, ownerSearch] = await call(`${search}&status=all&authorId=${owner}`, 'GET', owner)
    assert.deepEqual(
      ownerSearch.data.map(({ id }) => id),
      [draft.id],
    )
    assert.equal(searchCalls, 2)
    const [, literalSearch] = await call('/articles?q=%25', 'GET')
    assert.equal(literalSearch.total, 0)
    assert.equal(searchCalls, 2)
    const [publishedStatus, publication] = await call(path, 'PUT', owner, {
      status: 'published',
      tagList: [`${title.slice(0, 40)}-alpha`, `${title.slice(0, 40)}-beta`],
    })
    assert.equal(publishedStatus, 200)
    assert.equal(publication.status, 'published')
    assert.equal(publication.slug, title)
    const [popularStatus, popular] = await call('/articles/tags?limit=1&limit=2', 'GET')
    assert.equal(popularStatus, 200)
    assert.equal(popular.length, 1)
    const nextTitle = `${title}-edited`
    const [changed, edit] = await call(path, 'PUT', owner, {
      title: nextTitle,
      metadata: { fixture: true },
    })
    assert.equal(changed, 200)
    assert.equal(edit.title, nextTitle)
    assert.equal(edit.slug, title)
    assert.equal('metadata' in edit, false)
    assert.equal(indexed.get(draft.id).title, nextTitle)
    const movedTitle = `${title}-moved`
    const [moved, move] = await call(path, 'PUT', owner, { title: movedTitle, preserveSlug: false })
    assert.equal(moved, 200)
    assert.equal(move.slug, movedTitle)
    assert.deepEqual(await call(path, 'GET'), [
      404,
      {
        error: 'Article not found',
        errorKey: 'article.error.notFound',
      },
    ])
    assert.deepEqual(await call(`/articles/${movedTitle}`, 'DELETE', owner), [204, null])
    assert.equal(indexed.has(draft.id), false)

    const buckets = new Map()
    bond('rate-limit', {
      async consume(key) {
        const count = (buckets.get(key) ?? 0) + 1
        buckets.set(key, count)
        return {
          allowed: count < 2,
          total: 1,
          remaining: 0,
          resetAt: new Date(Date.now() + 30_000),
          retryAfter: 30,
        }
      },
    })
    const limitedInput = { title: `${title}-limited`, body: 'Synthetic text' }
    const allowed = await send('/articles', 'POST', owner, limitedInput)
    assert.equal(allowed.status, 201)
    assert.equal(allowed.headers.get('ratelimit-limit'), '1')
    assert.equal(allowed.headers.get('ratelimit-remaining'), '0')
    assert.ok(Number(allowed.headers.get('ratelimit-reset')) > 0)
    const limitedPath = `/articles/${(await allowed.json()).slug}`
    const refused = await send(limitedPath, 'PUT', owner, { title: `${title}-rejected` })
    assert.equal(refused.status, 429)
    assert.equal(refused.headers.get('retry-after'), '30')
    assert.equal((await refused.json()).errorKey, 'rateLimit.error.tooManyRequests')
    assert.equal((await call(limitedPath, 'DELETE', owner))[0], 429)
    assert.equal((await call(limitedPath, 'GET'))[0], 200)
    assert.equal((await call('/articles', 'POST', reader, limitedInput))[0], 201)
    const anonymous = await send('/articles', 'POST', null, limitedInput)
    assert.equal(anonymous.headers.get('ratelimit-limit'), '1')
    assert.equal(anonymous.status, 401)
    assert.equal((await call('/articles', 'POST', null, limitedInput))[0], 429)
    assert.equal(buckets.get(`resource:article:write:actor:${owner}`), 3)
    assert.equal(buckets.get(`resource:article:write:actor:${reader}`), 1)
    assert.equal(buckets.get('resource:article:write:ip:127.0.0.1'), 2)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool?.end()
    } finally {
      if (admin) {
        try {
          if (ownsSchema) await admin.query(`DROP SCHEMA "${title}" CASCADE`)
        } finally {
          await admin.end()
        }
      }
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }
}

try {
  await checkPublishedArticle(process.argv[2], process.argv[3])
  process.stdout.write(
    'Published Article scaffold metadata, draft listing, search, permalinks, and write rate limits passed\n',
  )
} catch {
  process.stderr.write('Published Article scaffold contract failed\n')
  process.exitCode = 1
}
