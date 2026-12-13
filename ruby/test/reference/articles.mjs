import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-article'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
for (const sql of [
  "CREATE TABLE articles (id TEXT PRIMARY KEY, slug TEXT UNIQUE, title TEXT, description TEXT,body TEXT,tagList TEXT,authorId TEXT,status TEXT,publishedAt TEXT,metadata TEXT DEFAULT '{}',createdAt TEXT,updatedAt TEXT)",
  'CREATE TABLE article_tags (id TEXT PRIMARY KEY,articleId TEXT,tag TEXT,position INTEGER,UNIQUE(articleId,tag))',
  'CREATE TABLE reactions (id TEXT PRIMARY KEY, resourceType TEXT,resourceId TEXT,userId TEXT,type TEXT,createdAt TEXT,updatedAt TEXT,UNIQUE(resourceType,resourceId,userId,type))',
  'CREATE TABLE follows (id TEXT PRIMARY KEY, followerId TEXT,targetType TEXT,targetId TEXT)',
  'CREATE TABLE comments (id TEXT PRIMARY KEY,resourceType TEXT,resourceId TEXT)',
  "INSERT INTO follows VALUES ('1','reader','user','author')",
])
  await db.query(sql)
const events = []
const methods = {
  create: 'POST',
  update: 'PUT',
  del: 'DELETE',
  favorite: 'POST',
  unfavorite: 'DELETE',
}
async function call(handler, actor, path, body = {}, query = {}) {
  const req = {
    method: methods[handler] ?? 'GET',
    params: { slug: path.split('/')[2] },
    body,
    query,
    headers: {},
  }
  const res = {
    locals: { session: { userId: actor } },
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    set() {
      return this
    },
    json(data) {
      events.push({ method: req.method, actor, path, body, query, status: this.code, data })
    },
    end() {
      this.json(null)
    },
  }
  await api[handler](req, res)
}
const article = {
  title: '  Feed ',
  body: ' First post ',
  tagList: [' ruby ', 'code', 'ruby'],
  metadata: { key: 1 },
  authorId: 'other',
}
const base = '/articles'
for (const input of [
  {},
  { title: ' ', body: '', tagList: [''], status: 'bad' },
  article,
  { title: 'Private', body: 'Draft text', status: 'draft', tagList: ['secret'] },
  { ...article, tagList: ['ruby'] },
])
  await call('create', 'author', base, input)
const slug = events[2].data.slug
const path = base + '/' + slug
const draft = base + '/private'
for (const actor of [null, 'author', 'reader']) {
  await call('read', actor, draft)
  for (const query of [
    {},
    { status: 'draft' },
    { status: 'all' },
    { status: 'draft', authorId: 'author' },
    { limit: '500', offset: '1', tag: 'ruby' },
  ])
    await call('list', actor, base, {}, query)
}
await call('tags', null, base + '/tags')
await call('feed', 'reader', base + '/feed')
await call('update', 'reader', draft, { body: 'no' })
await call('del', 'reader', path)
await call('favorite', 'author', draft + '/favorite')
await call('favorite', 'reader', path + '/favorite')
await call('read', 'author', path)
await call('list', 'reader', base, {}, { favoritedBy: 'reader' })
await call('unfavorite', 'reader', path + '/favorite')
await call('update', 'author', path, {
  title: 'New',
  preserveSlug: 'published',
  tagList: ['code'],
  metadata: {},
})
await call('update', 'author', draft, { title: 'Revised', status: 'published' })
await call('read', null, base + '/revised')
await call('del', 'author', path)
await call('read', null, path)
console.log(JSON.stringify(events))
await pool.end()
