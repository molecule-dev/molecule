import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { setPool, setStore, getStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'
import { setProvider as setAiProvider } from '@molecule/api-ai'
import { unbond } from '@molecule/api-bond'
import * as reputation from '@molecule/api-reputation'
import * as activityFeed from '@molecule/api-resource-activity-feed'
import * as aiConversation from '@molecule/api-resource-ai-conversation'
import * as article from '@molecule/api-resource-article'
import * as course from '@molecule/api-resource-course'
import * as forumThread from '@molecule/api-resource-forum-thread'

const __dirname = dirname(fileURLToPath(import.meta.url))
const target = process.argv[2]

async function execDdl(pool, pkgDir, files) {
  for (const file of files) {
    const raw = readFileSync(
      join(__dirname, 'node_modules', '@molecule', pkgDir, 'src', '__setup__', file),
      'utf8',
    ).replace(/^--.*$/gm, '')
    const translated = translateDdlToSqlite(raw)
    for (const stmt of translated
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      await pool.query(stmt)
    }
  }
}

function makeMockRes(userId = null) {
  const rec = { status: 200, body: undefined, headers: {}, chunks: [] }
  const res = {
    locals: userId ? { session: { userId } } : {},
    status(code) {
      rec.status = code
      return this
    },
    set(hdrs) {
      Object.assign(rec.headers, hdrs)
      return this
    },
    setHeader(k, v) {
      rec.headers[k] = v
      return this
    },
    flushHeaders() {},
    write(chunk) {
      rec.chunks.push(String(chunk))
    },
    json(data) {
      rec.body = data
      return this
    },
    send(data) {
      rec.body = data
      return this
    },
    end() {},
  }
  return { res, rec }
}

async function runRouter(
  router,
  method,
  path,
  { body = {}, query = {}, params = {}, userId = null } = {},
) {
  const m = method.toLowerCase()
  const layer = router.stack.find((s) => s.route && s.route.methods[m] && s.route.path === path)
  if (!layer) throw new Error(`Route not found: ${method} ${path}`)
  const req = { method: m.toUpperCase(), path, body, query, params }
  const { res, rec } = makeMockRes(userId)
  for (const h of layer.route.stack) {
    let proceed = false
    await h.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  return rec
}

async function runReputation() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  const baseStore = createStore(pool)
  // api-reputation@1.0.6 calls updateById on reputation_scores whose PK is userId.
  setStore({
    ...baseStore,
    async updateById(table, id, data) {
      if (table === 'reputation_scores') {
        const res = await baseStore.updateMany(
          table,
          [{ field: 'userId', operator: '=', value: id }],
          data,
        )
        const row = await baseStore.findOne(table, [{ field: 'userId', operator: '=', value: id }])
        return { data: row, affected: res.affected }
      }
      return baseStore.updateById(table, id, data)
    },
  })
  await execDdl(pool, 'api-reputation', [
    'badges.sql',
    'reputation_events.sql',
    'reputation_scores.sql',
  ])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'

  const levels = {
    default: [-50, 0, 99, 100, 499, 500, 1000, 5000, 1000000].map((s) =>
      reputation.computeLevel(s),
    ),
    custom: [0, 9, 10, 25, 100].map((s) => reputation.computeLevel(s, [0, 10, 20, 30])),
    empty: reputation.computeLevel(500, []),
  }

  const zero = await reputation.getScore(u2)
  const s1 = await reputation.recordEvent(u1, 'upvote', 50, {
    sourceId: 'post-1',
    metadata: { weight: 1 },
  })
  const s2 = await reputation.recordEvent(u1, 'accepted', 60, { sourceId: 'ans-2' })
  const s3 = await reputation.recordEvent(u1, 'undo', -20)
  const s4 = await reputation.recordEvent(u1, 'bounty', 1000)
  const current = await reputation.getScore(u1)
  const events = await reputation.getEvents(u1, 10)

  const b1 = await reputation.awardBadge(u1, 'first-post')
  const b1Dup = await reputation.awardBadge(u1, 'first-post')
  const b2 = await reputation.awardBadge(u1, 'top-contributor')
  const badgesBefore = await reputation.listBadges(u1)
  const revokedTrue = await reputation.revokeBadge(u1, 'first-post')
  const revokedFalse = await reputation.revokeBadge(u1, 'first-post')
  const badgesAfter = await reputation.listBadges(u1)

  const hRepMissing = makeMockRes()
  await reputation.getReputation({ params: {}, query: {}, body: {} }, hRepMissing.res)
  const hRepOk = makeMockRes()
  await reputation.getReputation({ params: { id: u1 }, query: {}, body: {} }, hRepOk.res)
  const hBadgesMissing = makeMockRes()
  await reputation.getBadges({ params: {}, query: {}, body: {} }, hBadgesMissing.res)
  const hBadgesOk = makeMockRes()
  await reputation.getBadges({ params: { id: u1 }, query: {}, body: {} }, hBadgesOk.res)

  await pool.end()
  return {
    levels,
    zero: {
      userId: zero.userId,
      score: zero.score,
      level: zero.level,
      updatedAt: zero.updatedAt.toISOString(),
    },
    scores: [s1, s2, s3, s4, current].map((s) => ({
      userId: s.userId,
      score: s.score,
      level: s.level,
    })),
    eventsCount: events.length,
    eventKinds: events.map((e) => e.kind),
    eventDeltas: events.map((e) => e.delta),
    badgeIdempotent: b1.id === b1Dup.id,
    badgesBeforeKinds: badgesBefore.map((b) => b.kind).sort(),
    revokedTrue,
    revokedFalse,
    badgesAfterKinds: badgesAfter.map((b) => b.kind),
    http: {
      repMissing: {
        status: hRepMissing.rec.status,
        errorKey: hRepMissing.rec.body.errorKey,
        error: hRepMissing.rec.body.error,
      },
      repOk: {
        status: hRepOk.rec.status,
        userId: hRepOk.rec.body.userId,
        score: hRepOk.rec.body.score,
        level: hRepOk.rec.body.level,
      },
      badgesMissing: {
        status: hBadgesMissing.rec.status,
        errorKey: hBadgesMissing.rec.body.errorKey,
      },
      badgesOk: {
        status: hBadgesOk.rec.status,
        count: hBadgesOk.rec.body.length,
        firstKind: hBadgesOk.rec.body[0]?.kind,
      },
    },
  }
}

async function runActivityFeed() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-activity-feed', ['activity-feeds.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'

  const call = async (fn, req, userId = null) => {
    const { res, rec } = makeMockRes(userId)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const logUnauth = await call(
    activityFeed.log,
    { body: { action: 'created', resourceType: 'post', resourceId: 'p1' } },
    null,
  )
  const logInvalid = await call(
    activityFeed.log,
    { body: { action: '', resourceType: 'post' } },
    u1,
  )
  const log1 = await call(
    activityFeed.log,
    {
      body: {
        actorId: u2,
        action: 'created',
        resourceType: 'post',
        resourceId: 'p1',
        metadata: { title: 'Hi' },
      },
    },
    u1,
  )
  await new Promise((r) => setTimeout(r, 15))
  const log2 = await call(
    activityFeed.log,
    { body: { action: 'commented', resourceType: 'post', resourceId: 'p1' } },
    u2,
  )
  await new Promise((r) => setTimeout(r, 15))
  const log3 = await call(
    activityFeed.log,
    { body: { action: 'created', resourceType: 'task', resourceId: 't1' } },
    u1,
  )

  const feedUnauth = await call(activityFeed.feed, {}, null)
  const feedAll = await call(activityFeed.feed, { query: {} }, u1)
  const feedFiltered = await call(
    activityFeed.feed,
    { query: { resourceType: 'post', action: 'created' } },
    u1,
  )
  const feedPaged = await call(activityFeed.feed, { query: { limit: '1', offset: '1' } }, u1)
  const feedCap = await call(activityFeed.feed, { query: { limit: '9999' } }, u1)

  const timelineUnauth = await call(
    activityFeed.timeline,
    { params: { resourceType: 'post', resourceId: 'p1' } },
    null,
  )
  const timelineOk = await call(
    activityFeed.timeline,
    { params: { resourceType: 'post', resourceId: 'p1' } },
    u1,
  )

  const unseenBefore = await call(activityFeed.unseen, {}, u1)
  const seenInvalid = await call(activityFeed.seen, { body: { upToId: '' } }, u1)
  const seenOk = await call(activityFeed.seen, { body: { upToId: log3.body.id } }, u1)
  const unseenAfterU1 = await call(activityFeed.unseen, {}, u1)
  const unseenAfterU2 = await call(activityFeed.unseen, {}, u2)
  await new Promise((r) => setTimeout(r, 15))
  const log4 = await call(
    activityFeed.log,
    { body: { action: 'updated', resourceType: 'post', resourceId: 'p1' } },
    u2,
  )
  const unseenAfterNew = await call(activityFeed.unseen, {}, u1)

  await pool.end()
  return {
    logUnauth: { status: logUnauth.status, errorKey: logUnauth.body.errorKey },
    logInvalid: { status: logInvalid.status, errorKey: logInvalid.body.errorKey },
    log1ActorSpoofBlocked: log1.status === 201 && log1.body.actorId === u1,
    feedUnauth: { status: feedUnauth.status, errorKey: feedUnauth.body.errorKey },
    feedAllTotal: feedAll.body.total,
    feedAllOrder: feedAll.body.data.map((a) => `${a.resourceType}:${a.action}`),
    feedFilteredTotal: feedFiltered.body.total,
    feedPaged: {
      total: feedPaged.body.total,
      limit: feedPaged.body.limit,
      offset: feedPaged.body.offset,
      count: feedPaged.body.data.length,
    },
    feedCapLimit: feedCap.body.limit,
    timelineUnauth: {
      status: timelineUnauth.status,
      errorKey: timelineUnauth.body.errorKey,
      error: timelineUnauth.body.error,
    },
    timelineTotal: timelineOk.body.total,
    unseenBefore: unseenBefore.body.count,
    seenInvalid: { status: seenInvalid.status, errorKey: seenInvalid.body.errorKey },
    seenOkStatus: seenOk.status,
    unseenAfterU1: unseenAfterU1.body.count,
    unseenAfterU2: unseenAfterU2.body.count,
    unseenAfterNew: unseenAfterNew.body.count,
    log4Status: log4.status,
  }
}

async function runAiConversation() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await pool.query(
    'CREATE TABLE projects (id TEXT PRIMARY KEY, userId TEXT NOT NULL, updatedAt TEXT)',
  )
  await execDdl(pool, 'api-resource-ai-conversation', ['conversations.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const p1 = 'aaaaaaaa-1234-4234-8234-aaaaaaaaaaaa'
  await getStore().create('projects', { id: p1, userId: u1, updatedAt: new Date().toISOString() })

  const call = async (fn, req, userId = null) => {
    const { res, rec } = makeMockRes(userId)
    await fn({ params: { projectId: p1 }, query: {}, body: {}, ...req }, res)
    return rec
  }

  unbond('ai')
  const unauth = await call(aiConversation.history, {}, null)
  const forbidden = await call(aiConversation.history, {}, u2)
  const emptyHistory = await call(aiConversation.history, {}, u1)
  const readMissing = await call(aiConversation.read, {}, u1)
  const badMsg = await call(aiConversation.chat, { body: { message: '' } }, u1)
  const noAi = await call(aiConversation.chat, { body: { message: 'Hello without AI' } }, u1)

  const seenChatParams = []
  setAiProvider({
    name: 'mock',
    async *chat(params) {
      seenChatParams.push(params)
      yield { type: 'text', content: 'Hi ' }
      yield { type: 'text', content: 'there!' }
      yield { type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } }
    },
  })

  const withAi = await call(
    aiConversation.chat,
    {
      body: {
        message: 'Second turn',
        model: 'test-model',
        attachments: [
          { mediaType: 'image/png', data: 'abc' },
          { mediaType: 'application/pdf', data: 'def', filename: 'doc.pdf' },
          { mediaType: 'text/plain', data: 'ghi', filename: 'note.txt' },
        ],
      },
    },
    u1,
  )

  const histAfter = await call(aiConversation.history, {}, u1)
  const readAfter = await call(aiConversation.read, {}, u1)
  const badUpdate = await call(aiConversation.update, { body: { aiContext: ['nope'] } }, u1)
  const okUpdate = await call(
    aiConversation.update,
    { body: { aiContext: { system: 'Be brief', model: 'm1' } } },
    u1,
  )

  // Add second conversation to verify ambiguity check on clear without conversationId
  const extra = await getStore().create('conversations', {
    projectId: p1,
    messages: '[]',
    aiContext: '{}',
  })
  const clearAmbiguous = await call(aiConversation.clear, {}, u1)
  const clearSecond = await call(
    aiConversation.clear,
    { query: { conversationId: extra.data.id } },
    u1,
  )
  const clearFirst = await call(aiConversation.clear, {}, u1)
  const histCleared = await call(aiConversation.history, {}, u1)

  unbond('ai')
  await pool.end()

  const parseSse = (chunks) =>
    chunks
      .filter((c) => c.startsWith('data: '))
      .map((c) => JSON.parse(c.slice(6).trim()))
      .map((e) => (e.type === 'conversation' ? { type: 'conversation', hasId: Boolean(e.id) } : e))

  return {
    unauth: { status: unauth.status, errorKey: unauth.body.errorKey },
    forbidden: { status: forbidden.status, errorKey: forbidden.body.errorKey },
    emptyHistory: emptyHistory.body,
    readMissing: { status: readMissing.status, errorKey: readMissing.body.errorKey },
    badMsg: { status: badMsg.status, errorKey: badMsg.body.errorKey },
    noAiEvents: parseSse(noAi.chunks),
    withAiEvents: parseSse(withAi.chunks),
    attachmentBlocks: seenChatParams[0].messages.at(-1).content,
    historyRoles: histAfter.body.messages.map((m) => [
      m.role,
      m.content,
      (m.toolCalls ?? []).length,
    ]),
    readHasContext: readAfter.status === 200 && typeof readAfter.body.aiContext === 'object',
    badUpdate: { status: badUpdate.status, errorKey: badUpdate.body.errorKey },
    okUpdateContext: okUpdate.body.aiContext,
    clearAmbiguous: { status: clearAmbiguous.status, errorKey: clearAmbiguous.body.errorKey },
    clearSecondStatus: clearSecond.status,
    clearFirstStatus: clearFirst.status,
    histCleared: histCleared.body,
  }
}

async function runArticle() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-article', ['articles.sql'])
  await pool.query(
    'CREATE TABLE reactions (id TEXT PRIMARY KEY, resourceType TEXT, resourceId TEXT, userId TEXT, type TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)',
  )
  await pool.query(
    'CREATE TABLE follows (id TEXT PRIMARY KEY, followerId TEXT, targetType TEXT, targetId TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)',
  )

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const call = async (fn, req, userId = null) => {
    const { res, rec } = makeMockRes(userId)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const createUnauth = await call(article.create, { body: { title: 'Hi', body: 'World' } }, null)
  const createInvalid = await call(article.create, { body: { title: '', body: 'World' } }, u1)

  const a1 = await call(
    article.create,
    {
      body: {
        title: 'Hello World',
        description: 'Intro post',
        body: 'First body',
        tagList: [' php ', 'js', 'php'],
      },
    },
    u1,
  )
  const a2 = await call(
    article.create,
    {
      body: { title: 'Hello World', body: 'Second body', tagList: ['php', 'rust'] },
    },
    u1,
  )
  const aFeed = await call(
    article.create,
    { body: { title: 'Feed', body: 'Reserved slug test' } },
    u1,
  )
  const aDraft = await call(
    article.create,
    {
      body: { title: 'Secret Draft', body: 'Draft body', tagList: ['draft-only'], status: 'draft' },
    },
    u1,
  )

  const readDraftAnon = await call(article.read, { params: { slug: aDraft.body.slug } }, null)
  const readDraftAuthor = await call(article.read, { params: { slug: aDraft.body.slug } }, u1)
  const listPub = await call(article.list, { query: {} }, null)
  const listDraftsAnon = await call(article.list, { query: { status: 'draft' } }, null)
  const listDraftsAuthor = await call(article.list, { query: { status: 'draft' } }, u1)
  const listAllAuthor = await call(article.list, { query: { status: 'all' } }, u1)
  const listSearch = await call(article.list, { query: { q: 'SECOND' } }, null)
  const listTag = await call(article.list, { query: { tag: 'rust' } }, null)
  const tagsAll = await call(article.tags, { query: {} }, null)
  const tagsTop1 = await call(article.tags, { query: { limit: '1' } }, null)

  const updDraftOther = await call(
    article.update,
    { params: { slug: aDraft.body.slug }, body: { title: 'Hacked' } },
    u2,
  )
  const updPubOther = await call(
    article.update,
    { params: { slug: a1.body.slug }, body: { title: 'Hacked' } },
    u2,
  )
  const updKeepSlug = await call(
    article.update,
    {
      params: { slug: a1.body.slug },
      body: { title: 'Hello World Updated', preserveSlug: 'published' },
    },
    u1,
  )
  const updNewSlug = await call(
    article.update,
    {
      params: { slug: a2.body.slug },
      body: { title: 'Brand New Title', preserveSlug: false },
    },
    u1,
  )
  const publishDraft = await call(
    article.update,
    {
      params: { slug: aDraft.body.slug },
      body: { status: 'published' },
    },
    u1,
  )

  // Favorites & follows feed
  const fav1 = await article.setFavorite(a1.body.slug, u2, true)
  const favDup = await article.setFavorite(a1.body.slug, u2, true)
  const unfav = await article.setFavorite(a1.body.slug, u2, false)

  await getStore().create('follows', { followerId: u2, targetType: 'user', targetId: u1 })
  const feedU2 = await call(article.feed, { query: {} }, u2)

  // Access policy checks
  const aDraft2 = await article.createArticle(u1, {
    title: 'Another Draft',
    body: 'B',
    status: 'draft',
  })
  const access = {
    pubReadAnon: await article.checkArticleResourceAccess({
      resourceId: a1.body.slug,
      action: 'read',
      viewerId: null,
    }),
    pubCreateAnon: await article.checkArticleResourceAccess({
      resourceId: a1.body.slug,
      action: 'create',
      viewerId: null,
    }),
    pubModOther: await article.checkArticleResourceAccess({
      resourceId: a1.body.slug,
      action: 'moderate',
      viewerId: u2,
    }),
    pubModAuthor: await article.checkArticleResourceAccess({
      resourceId: a1.body.slug,
      action: 'moderate',
      viewerId: u1,
    }),
    draftReadAnon: await article.checkArticleResourceAccess({
      resourceId: aDraft2.slug,
      action: 'read',
      viewerId: null,
    }),
    draftReadAuthor: await article.checkArticleResourceAccess({
      resourceId: aDraft2.slug,
      action: 'read',
      viewerId: u1,
    }),
    draftCreateAuthor: await article.checkArticleResourceAccess({
      resourceId: aDraft2.slug,
      action: 'create',
      viewerId: u1,
    }),
  }

  const delOther = await call(article.del, { params: { slug: a1.body.slug } }, u2)
  const delAuthor = await call(article.del, { params: { slug: a1.body.slug } }, u1)
  const readDeleted = await call(article.read, { params: { slug: a1.body.slug } }, u1)

  await pool.end()
  return {
    createUnauth: { status: createUnauth.status, errorKey: createUnauth.body.errorKey },
    createInvalid: { status: createInvalid.status, errorKey: createInvalid.body.errorKey },
    slugs: [a1.body.slug, a2.body.slug, aFeed.body.slug, aDraft.body.slug],
    a1Tags: a1.body.tagList,
    aDraftPublishedAt: aDraft.body.publishedAt,
    readDraftAnon: readDraftAnon.status,
    readDraftAuthor: readDraftAuthor.status,
    listPubTotal: listPub.body.total,
    listDraftsAnonTotal: listDraftsAnon.body.total,
    listDraftsAuthorTotal: listDraftsAuthor.body.total,
    listAllAuthorTotal: listAllAuthor.body.total,
    listSearchSlugs: listSearch.body.data.map((a) => a.slug),
    listTagSlugs: listTag.body.data.map((a) => a.slug),
    tagsAll: tagsAll.body,
    tagsTop1: tagsTop1.body,
    updDraftOther: updDraftOther.status,
    updPubOther: { status: updPubOther.status, errorKey: updPubOther.body.errorKey },
    updKeepSlug: updKeepSlug.body.slug,
    updNewSlug: updNewSlug.body.slug,
    publishDraftNowPublished:
      publishDraft.body.status === 'published' && publishDraft.body.publishedAt !== null,
    favCounts: [
      fav1?.favoritesCount,
      fav1?.favorited,
      favDup?.favoritesCount,
      unfav?.favoritesCount,
      unfav?.favorited,
    ],
    feedU2Total: feedU2.body.total,
    access,
    delOther: { status: delOther.status, errorKey: delOther.body.errorKey },
    delAuthor: delAuthor.status,
    readDeleted: readDeleted.status,
  }
}

async function runCourse() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-course', ['courses.sql'])

  const orgId = '00000000-1234-4234-8234-000000000001'
  const creator = '11111111-1234-4234-8234-111111111111'
  const ta = '22222222-1234-4234-8234-222222222222'
  const student = '33333333-1234-4234-8234-333333333333'
  const outsider = '44444444-1234-4234-8234-444444444444'
  const missingId = '99999999-1234-4234-8234-999999999999'

  const c1 = await course.createCourse({
    org_id: orgId,
    title: 'Algebra 101',
    created_by: creator,
    slug: 'alg-101',
  })
  const c2 = await course.createCourse({
    org_id: orgId,
    title: 'Calculus 201',
    created_by: creator,
    status: 'published',
  })
  const updated = await course.updateCourse(c1.id, { status: 'published', description: 'Intro' })
  const listedPub = await course.listCourses(orgId, { status: 'published' })

  const m2 = await course.createModule({ course_id: c1.id, title: 'Week 2', sort_order: 2 })
  const m1 = await course.createModule({ course_id: c1.id, title: 'Week 1', sort_order: 1 })
  const mods = await course.listModules(c1.id)
  const m1Upd = await course.updateModule(m1.id, { title: 'Week 1 Revised' })

  const item1 = await course.createModuleItem({
    module_id: m1.id,
    kind: 'video',
    payload: { url: 'https://v.test/1' },
    sort_order: 1,
  })
  const item2 = await course.createModuleItem({
    module_id: m1.id,
    kind: 'reading',
    payload: 'plain-text-scalar',
    sort_order: 2,
  })
  const items = await course.listModuleItems(m1.id)

  const eTa = await course.createEnrollment({ user_id: ta, course_id: c1.id, role: 'ta' })
  const eTaDup = await course.createEnrollment({ user_id: ta, course_id: c1.id, role: 'student' })
  const eStu = await course.createEnrollment({
    user_id: student,
    course_id: c1.id,
    role: 'student',
  })
  const enrolls = await course.listEnrollments(c1.id)
  const enrollsTa = await course.listEnrollments(c1.id, { role: 'ta' })

  const captureErr = async (fn) => {
    try {
      await fn()
      return { ok: true }
    } catch (e) {
      return {
        ok: false,
        name: e.name,
        errorKey: e.errorKey,
        message: String(e.message).replaceAll(c1.id, '<courseId>'),
      }
    }
  }

  const aclBeforeDrop = {
    creatorStaff: await course.isCourseStaff(creator, c1.id),
    taStaff: await course.isCourseStaff(ta, c1.id),
    studentStaff: await course.isCourseStaff(student, c1.id),
    studentEnrolled: await course.isEnrolled(student, c1.id),
    outsiderEnrolled: await course.isEnrolled(outsider, c1.id),
    assertCreatorStaff: await captureErr(() => course.assertCourseStaff(creator, c1.id)),
    assertStudentStaff: await captureErr(() => course.assertCourseStaff(student, c1.id)),
    assertMissingStaff: await captureErr(() => course.assertCourseStaff(creator, missingId)),
    assertStudentEnrolled: await captureErr(() => course.assertEnrolled(student, c1.id)),
    assertOutsiderEnrolled: await captureErr(() => course.assertEnrolled(outsider, c1.id)),
    assertMissingEnrolled: await captureErr(() => course.assertEnrolled(student, missingId)),
  }

  await course.updateEnrollment(eTa.id, { status: 'dropped' })
  const taStaffAfterDrop = await course.isCourseStaff(ta, c1.id)
  const delItem = await course.deleteModuleItem(item2.id)
  const delMod = await course.deleteModule(m2.id)
  const delEnroll = await course.deleteEnrollment(eStu.id)
  const delCourse = await course.deleteCourse(c2.id)

  await pool.end()
  return {
    c1Status: c1.status,
    updatedStatus: updated?.status,
    listedPubTotal: listedPub.total,
    modTitles: mods.map((m) => m.title),
    m1UpdTitle: m1Upd?.title,
    itemKinds: items.map((i) => i.kind),
    item1IdPresent: Boolean(item1.id),
    enrollIdempotent: eTa.id === eTaDup.id && eTaDup.role === 'ta',
    enrollsTotal: enrolls.length,
    enrollsTaCount: enrollsTa.length,
    aclBeforeDrop,
    taStaffAfterDrop,
    deletedFlags: [delItem, delMod, delEnroll, delCourse],
  }
}

async function runForumThread() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-forum-thread', ['forum_threads.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const mod = '33333333-1234-4234-8234-333333333333'
  const cat = '44444444-1234-4234-8234-444444444444'

  const router = forumThread.createForumThreadRouter({ isModeratorFor: (id) => id === mod })

  const createUnauth = await runRouter(router, 'post', '/', {
    body: { title: 'T', body: 'B' },
    userId: null,
  })
  const createBad = await runRouter(router, 'post', '/', {
    body: { title: '', body: 'B' },
    userId: u1,
  })
  const t1 = await runRouter(router, 'post', '/', {
    body: { title: 'Hello Forum!', body: 'Body 1', category_id: cat },
    userId: u1,
  })
  const t2 = await runRouter(router, 'post', '/', {
    body: { title: 'Second Thread', body: 'Body 2' },
    userId: u2,
  })

  const read1 = await runRouter(router, 'get', '/:id', { params: { id: t1.body.id } })
  const read2 = await runRouter(router, 'get', '/:id', { params: { id: t1.body.id } })

  const updOther = await runRouter(router, 'put', '/:id', {
    params: { id: t1.body.id },
    body: { title: 'Nope' },
    userId: u2,
  })
  const updAuthorPin = await runRouter(router, 'put', '/:id', {
    params: { id: t1.body.id },
    body: { is_pinned: true },
    userId: u1,
  })
  const updAuthorTitle = await runRouter(router, 'put', '/:id', {
    params: { id: t1.body.id },
    body: { title: 'Hello Forum Edited' },
    userId: u1,
  })
  const updModPin = await runRouter(router, 'put', '/:id', {
    params: { id: t2.body.id },
    body: { is_pinned: true },
    userId: mod,
  })

  const r1 = await runRouter(router, 'post', '/:id/replies', {
    params: { id: t1.body.id },
    body: { body: 'First reply' },
    userId: u2,
  })
  const r2 = await runRouter(router, 'post', '/:id/replies', {
    params: { id: t1.body.id },
    body: { body: 'Nested reply', parent_reply_id: r1.body.id },
    userId: u1,
  })
  const rCrossParent = await runRouter(router, 'post', '/:id/replies', {
    params: { id: t2.body.id },
    body: { body: 'Bad parent', parent_reply_id: r1.body.id },
    userId: u1,
  })

  // Lock t1 and try replying
  await runRouter(router, 'put', '/:id', {
    params: { id: t1.body.id },
    body: { status: 'locked' },
    userId: mod,
  })
  const rLocked = await runRouter(router, 'post', '/:id/replies', {
    params: { id: t1.body.id },
    body: { body: 'Too late' },
    userId: u1,
  })

  // Voting idempotency & flip
  const v1 = await runRouter(router, 'post', '/:id/vote', {
    params: { id: t1.body.id },
    body: { value: 1 },
    userId: u1,
  })
  const v2 = await runRouter(router, 'post', '/:id/vote', {
    params: { id: t1.body.id },
    body: { value: 1 },
    userId: u1,
  })
  const v3 = await runRouter(router, 'post', '/:id/vote', {
    params: { id: t1.body.id },
    body: { value: -1 },
    userId: u1,
  })
  const v4 = await runRouter(router, 'post', '/:id/vote', {
    params: { id: t1.body.id },
    body: { value: 1 },
    userId: u2,
  })
  const vr1 = await runRouter(router, 'post', '/replies/:replyId/vote', {
    params: { replyId: r1.body.id },
    body: { value: 1 },
    userId: u1,
  })

  const listPinned = await runRouter(router, 'get', '/', { query: { sort: 'pinned' } })
  const listCat = await runRouter(router, 'get', '/', { query: { category_id: cat } })
  const repliesBefore = await runRouter(router, 'get', '/:id/replies', {
    params: { id: t1.body.id },
  })

  const delReplyOther = await runRouter(router, 'delete', '/replies/:replyId', {
    params: { replyId: r1.body.id },
    userId: u1,
  })
  const delReplyAuthor = await runRouter(router, 'delete', '/replies/:replyId', {
    params: { replyId: r1.body.id },
    userId: u2,
  })
  const repliesAfter = await runRouter(router, 'get', '/:id/replies', {
    params: { id: t1.body.id },
  })

  const delThreadOther = await runRouter(router, 'delete', '/:id', {
    params: { id: t1.body.id },
    userId: u2,
  })
  const delThreadMod = await runRouter(router, 'delete', '/:id', {
    params: { id: t1.body.id },
    userId: mod,
  })
  const readGone = await runRouter(router, 'get', '/:id', { params: { id: t1.body.id } })

  await pool.end()
  return {
    createUnauth: createUnauth.status,
    createBad: createBad.status,
    t1Slug: t1.body.slug,
    viewCounts: [read1.body.view_count, read2.body.view_count],
    updStatuses: [updOther.status, updAuthorPin.status, updAuthorTitle.status, updModPin.status],
    updAuthorNewTitle: updAuthorTitle.body.title,
    rCrossParent: rCrossParent.status,
    rLocked: { status: rLocked.status, error: rLocked.body.error },
    votes: [v1.body.score, v2.body.score, v3.body.score, v4.body.score, vr1.body.score],
    listPinnedFirstTitle: listPinned.body.data[0].title,
    listCatTotal: listCat.body.total,
    repliesCount: repliesBefore.body.length,
    delReplyOther: delReplyOther.status,
    delReplyAuthor: delReplyAuthor.status,
    softDeletedBody: repliesAfter.body[0].body,
    softDeletedFlag: Boolean(repliesAfter.body[0].is_deleted),
    delThreadOther: delThreadOther.status,
    delThreadMod: delThreadMod.status,
    readGone: readGone.status,
  }
}

const runners = {
  reputation: runReputation,
  'resource-activity-feed': runActivityFeed,
  'resource-ai-conversation': runAiConversation,
  'resource-article': runArticle,
  'resource-course': runCourse,
  'resource-forum-thread': runForumThread,
}

const fn = runners[target]
if (!fn) {
  console.error(`Unknown target: ${target}`)
  process.exit(1)
}
const result = await fn()
console.log(JSON.stringify(result))
