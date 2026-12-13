import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const kind = process.argv[2]

const silentLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}
bond('logger', silentLogger)

async function applySetupSql(pool, pkgName) {
  const dir = join(__dirname, 'node_modules', '@molecule', pkgName, 'src', '__setup__')
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8')
    const translated = translateDdlToSqlite(raw)
    const stripped = translated
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n')
    for (const stmt of stripped.split(';')) {
      const sql = stmt.trim()
      if (!sql) continue
      try {
        await pool.query(sql)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already exists|duplicate column name/i.test(msg)) throw err
      }
    }
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

async function invokeHandler(
  handler,
  { params = {}, body = {}, query = {}, session = undefined, locals = {} } = {},
) {
  const result = { status: 200, headers: {}, body: null }
  const req = { params, body, query, headers: {}, ip: '127.0.0.1' }
  const res = {
    locals: { ...locals, session },
    setHeader(k, v) {
      result.headers[k] = String(v)
    },
    status(code) {
      result.status = code
      return this
    },
    json(data) {
      result.body = data
      return this
    },
    send(data) {
      result.body = data
      return this
    },
    end() {
      return this
    },
  }
  await handler(req, res)
  return result
}

async function invokeRouter(
  router,
  method,
  routePath,
  { params = {}, body = {}, query = {}, session = undefined } = {},
) {
  const layer = router.stack.find(
    (s) => s.route && s.route.methods[method.toLowerCase()] && s.route.path === routePath,
  )
  if (!layer) {
    throw new Error(`Route not found: ${method} ${routePath}`)
  }
  const result = { status: 200, headers: {}, body: null }
  const req = { params, body, query, headers: {}, ip: '127.0.0.1' }
  const res = {
    locals: { session },
    setHeader(k, v) {
      result.headers[k] = String(v)
    },
    status(code) {
      result.status = code
      return this
    },
    json(data) {
      result.body = data
      return this
    },
    send(data) {
      result.body = data
      return this
    },
    end() {
      return this
    },
  }
  for (const sub of layer.route.stack) {
    let proceed = false
    await sub.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  return result
}

async function runMessage() {
  const mod = await import('@molecule/api-resource-message')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-message')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const userC = '33333333-3333-4333-8333-333333333333'
  const out = {}

  out.canonicalAB = mod.canonicaliseParticipants(userB, userA)
  out.roomId = mod.threadRoomId('abc')

  out.unauth = await invokeHandler(mod.createThread, { body: { participantId: userB } })
  out.selfThread = await invokeHandler(mod.createThread, {
    body: { participantId: userA },
    session: { userId: userA },
  })
  out.badBody = await invokeHandler(mod.createThread, {
    body: { participantId: '' },
    session: { userId: userA },
  })

  // Create thread B -> A, verify canonical participant ordering & idempotency
  const t1 = await invokeHandler(mod.createThread, {
    body: { participantId: userA },
    session: { userId: userB },
  })
  out.t1 = t1
  const threadId = t1.body.id

  const t1Again = await invokeHandler(mod.createThread, {
    body: { participantId: userB },
    session: { userId: userA },
  })
  out.t1SameId = t1Again.body.id === threadId
  out.t1AgainStatus = t1Again.status

  out.readA = await invokeHandler(mod.readThread, {
    params: { threadId },
    session: { userId: userA },
  })
  out.readC = await invokeHandler(mod.readThread, {
    params: { threadId },
    session: { userId: userC },
  })
  out.readMissing = await invokeHandler(mod.readThread, {
    params: { threadId: '99999999-9999-4999-8999-999999999999' },
    session: { userId: userA },
  })

  out.sendBad = await invokeHandler(mod.sendMessageHandler, {
    params: { threadId },
    body: { body: '' },
    session: { userId: userA },
  })
  out.sendForbidden = await invokeHandler(mod.sendMessageHandler, {
    params: { threadId },
    body: { body: 'Intruder' },
    session: { userId: userC },
  })

  const msg1 = await invokeHandler(mod.sendMessageHandler, {
    params: { threadId },
    body: {
      body: 'Hello Bob',
      attachments: [{ url: 'https://example.com/a.png', mime: 'image/png' }],
    },
    session: { userId: userA },
  })
  out.msg1 = msg1
  await tick()

  const msg2 = await invokeHandler(mod.sendMessageHandler, {
    params: { threadId },
    body: { body: 'Second from Alice' },
    session: { userId: userA },
  })
  out.msg2 = msg2

  out.unreadA = await invokeHandler(mod.unreadCount, { session: { userId: userA } })
  out.unreadB = await invokeHandler(mod.unreadCount, { session: { userId: userB } })
  out.listThreadsB = await invokeHandler(mod.listThreads, { query: {}, session: { userId: userB } })

  out.listMsgsB = await invokeHandler(mod.listMessagesHandler, {
    params: { threadId },
    query: { limit: '10' },
    session: { userId: userB },
  })
  out.listMsgsC = await invokeHandler(mod.listMessagesHandler, {
    params: { threadId },
    query: {},
    session: { userId: userC },
  })

  out.markReadC = await invokeHandler(mod.markReadHandler, {
    params: { threadId },
    session: { userId: userC },
  })
  out.markReadB = await invokeHandler(mod.markReadHandler, {
    params: { threadId },
    session: { userId: userB },
  })
  out.unreadBAfterRead = await invokeHandler(mod.unreadCount, { session: { userId: userB } })

  out.editOther = await invokeHandler(mod.editMessageHandler, {
    params: { messageId: msg1.body.id },
    body: { body: 'Hacked' },
    session: { userId: userB },
  })
  out.editBad = await invokeHandler(mod.editMessageHandler, {
    params: { messageId: msg1.body.id },
    body: { body: '' },
    session: { userId: userA },
  })
  out.editOwn = await invokeHandler(mod.editMessageHandler, {
    params: { messageId: msg1.body.id },
    body: { body: 'Hello Bob (edited)' },
    session: { userId: userA },
  })

  out.deleteOther = await invokeHandler(mod.deleteMessageHandler, {
    params: { messageId: msg2.body.id },
    session: { userId: userB },
  })
  out.deleteOwn = await invokeHandler(mod.deleteMessageHandler, {
    params: { messageId: msg2.body.id },
    session: { userId: userA },
  })
  out.editDeleted = await invokeHandler(mod.editMessageHandler, {
    params: { messageId: msg2.body.id },
    body: { body: 'After delete' },
    session: { userId: userA },
  })
  out.listMsgsAfter = await invokeHandler(mod.listMessagesHandler, {
    params: { threadId },
    query: {},
    session: { userId: userA },
  })

  await pool.end()
  return out
}

async function runThread() {
  const mod = await import('@molecule/api-resource-thread')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-thread')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const out = {}

  out.unauth = await invokeHandler(mod.create, { body: { title: 'Hi' } })
  out.badTitle = await invokeHandler(mod.create, {
    body: { title: '' },
    session: { userId: userA },
  })

  const t1 = await invokeHandler(mod.create, {
    body: { title: 'Design Review', resourceType: 'project', resourceId: 'proj-1' },
    session: { userId: userA },
  })
  out.t1 = t1
  const tid = t1.body.id

  const t2 = await invokeHandler(mod.create, {
    body: { title: 'General', resourceType: 'project', resourceId: 'proj-2' },
    session: { userId: userB },
  })
  out.t2 = t2

  out.listAll = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })
  out.listFiltered = await invokeHandler(mod.list, {
    query: { resourceType: 'project', resourceId: 'proj-1' },
    session: { userId: userA },
  })
  out.readT1 = await invokeHandler(mod.read, {
    params: { threadId: tid },
    session: { userId: userA },
  })
  out.readMissing = await invokeHandler(mod.read, {
    params: { threadId: '99999999-9999-4999-8999-999999999999' },
    session: { userId: userA },
  })

  out.addMsgBad = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: '' },
    session: { userId: userA },
  })
  const m1 = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: 'Opening note' },
    session: { userId: userA },
  })
  out.m1 = m1
  await tick()

  out.m2Forbidden = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: 'Intruder reply' },
    session: { userId: userB },
  })

  const m2 = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: 'Follow-up from Alice' },
    session: { userId: userA },
  })
  out.m2 = m2

  out.listMsgs = await invokeHandler(mod.listMessages, {
    params: { threadId: tid },
    query: { limit: '20', offset: '0' },
    session: { userId: userA },
  })

  out.unreadABefore = await invokeHandler(mod.unread, { session: { userId: userA } })
  out.markReadBadBody = await invokeHandler(mod.markThreadRead, {
    params: { threadId: tid },
    body: {},
    session: { userId: userA },
  })
  out.markReadMissing = await invokeHandler(mod.markThreadRead, {
    params: { threadId: tid },
    body: { lastReadMessageId: '99999999-9999-4999-8999-999999999999' },
    session: { userId: userA },
  })
  out.markReadA = await invokeHandler(mod.markThreadRead, {
    params: { threadId: tid },
    body: { lastReadMessageId: m2.body.id },
    session: { userId: userA },
  })
  out.unreadAAfter = await invokeHandler(mod.unread, { session: { userId: userA } })

  out.updateMsgForbidden = await invokeHandler(mod.updateMsg, {
    params: { messageId: m1.body.id },
    body: { body: 'Bob edit' },
    session: { userId: userB },
  })
  out.updateMsgOwn = await invokeHandler(mod.updateMsg, {
    params: { messageId: m1.body.id },
    body: { body: 'Opening note v2' },
    session: { userId: userA },
  })

  out.updateThreadForbidden = await invokeHandler(mod.update, {
    params: { threadId: tid },
    body: { title: 'Hijack' },
    session: { userId: userB },
  })
  out.closeThread = await invokeHandler(mod.update, {
    params: { threadId: tid },
    body: { title: 'Design Review (Closed)', closed: true },
    session: { userId: userA },
  })
  out.addMsgClosed = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: 'Late reply' },
    session: { userId: userA },
  })
  out.reopenThread = await invokeHandler(mod.update, {
    params: { threadId: tid },
    body: { closed: false },
    session: { userId: userA },
  })
  out.addMsgReopened = await invokeHandler(mod.createMessage, {
    params: { threadId: tid },
    body: { body: 'Reopened reply' },
    session: { userId: userA },
  })

  out.deleteMsgForbidden = await invokeHandler(mod.deleteMsg, {
    params: { messageId: m1.body.id },
    session: { userId: userB },
  })
  out.deleteMsgOwn = await invokeHandler(mod.deleteMsg, {
    params: { messageId: m1.body.id },
    session: { userId: userA },
  })

  out.deleteThreadForbidden = await invokeHandler(mod.del, {
    params: { threadId: tid },
    session: { userId: userB },
  })
  out.deleteThreadOwn = await invokeHandler(mod.del, {
    params: { threadId: tid },
    session: { userId: userA },
  })
  out.readAfterDelete = await invokeHandler(mod.read, {
    params: { threadId: tid },
    session: { userId: userA },
  })

  await pool.end()
  return out
}

async function runShare() {
  const mod = await import('@molecule/api-resource-share')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-share')

  const owner = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const userC = '33333333-3333-4333-8333-333333333333'
  const out = {}

  // Default-deny before registering authorizer
  mod.setShareAdminAuthorizer(null)
  out.defaultDenyCreate = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userB,
      role: 'viewer',
    },
    session: { userId: owner },
  })

  // Register resource ownership authorizer
  mod.setShareAdminAuthorizer((resourceType, resourceId, userId) => {
    return resourceType === 'doc' && resourceId === 'doc-1' && userId === owner
  })

  out.unauth = await invokeHandler(mod.create, { body: {} })
  out.badRole = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userB,
      role: 'superadmin',
    },
    session: { userId: owner },
  })
  out.forbiddenCreate = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userC,
      role: 'viewer',
    },
    session: { userId: userB },
  })

  const s1 = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userB,
      role: 'viewer',
    },
    session: { userId: owner },
  })
  out.s1 = s1

  // Upsert upgrades role on same (resourceType, resourceId, principalType, principalId)
  const s1Upsert = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userB,
      role: 'editor',
    },
    session: { userId: owner },
  })
  out.s1Upsert = s1Upsert
  out.s1SameId = s1Upsert.body.id === s1.body.id

  // Team share + expired user share
  await tick()
  const sTeam = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'team',
      principalId: 'team-eng',
      role: 'commenter',
    },
    session: { userId: owner },
  })
  out.sTeam = sTeam
  await tick()

  const past = new Date(Date.now() - 60_000).toISOString()
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const sExpired = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      resourceId: 'doc-1',
      principalType: 'user',
      principalId: userC,
      role: 'viewer',
      expiresAt: past,
    },
    session: { userId: owner },
  })
  out.sExpired = sExpired

  out.listForbidden = await invokeHandler(mod.list, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userB },
  })
  out.listActive = await invokeHandler(mod.list, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    query: {},
    session: { userId: owner },
  })
  out.listAll = await invokeHandler(mod.list, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    query: { includeExpired: 'true' },
    session: { userId: owner },
  })

  out.readRoleB = await invokeHandler(mod.read, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userB },
  })
  out.readRoleC = await invokeHandler(mod.read, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userC },
  })
  out.effectiveWithTeam = await mod.getEffectiveRole('doc', 'doc-1', userC, ['team-eng'])
  out.canAccessEditor = await mod.canAccess('doc', 'doc-1', userB, 'editor')
  out.canAccessOwner = await mod.canAccess('doc', 'doc-1', userB, 'owner')
  out.roleSat = [
    mod.roleSatisfies('editor', 'viewer'),
    mod.roleSatisfies('viewer', 'editor'),
    mod.compareRoles('owner', 'commenter') > 0,
  ]

  out.updateForbidden = await invokeHandler(mod.update, {
    params: { id: s1.body.id },
    body: { role: 'commenter' },
    session: { userId: userB },
  })
  out.updateShare = await invokeHandler(mod.update, {
    params: { id: s1.body.id },
    body: { role: 'commenter', expiresAt: future },
    session: { userId: owner },
  })

  // Links
  out.createLinkForbidden = await invokeHandler(mod.createLink, {
    body: { resourceType: 'doc', resourceId: 'doc-1', role: 'viewer' },
    session: { userId: userB },
  })
  const link = await invokeHandler(mod.createLink, {
    body: { resourceType: 'doc', resourceId: 'doc-1', role: 'viewer', expiresAt: future },
    session: { userId: owner },
  })
  out.link = link

  const expiredLink = await invokeHandler(mod.createLink, {
    body: { resourceType: 'doc', resourceId: 'doc-1', role: 'viewer', expiresAt: past },
    session: { userId: owner },
  })
  out.listLinks = await invokeHandler(mod.listLinks, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: owner },
  })
  out.resolveValid = await invokeHandler(mod.resolveLink, { params: { slug: link.body.slug } })
  out.resolveExpired = await invokeHandler(mod.resolveLink, {
    params: { slug: expiredLink.body.slug },
  })
  out.resolveMissing = await invokeHandler(mod.resolveLink, { params: { slug: 'does-not-exist' } })

  out.revokeForbidden = await invokeHandler(mod.revokeLink, {
    params: { id: link.body.id },
    session: { userId: userB },
  })
  out.revokeLink = await invokeHandler(mod.revokeLink, {
    params: { id: link.body.id },
    session: { userId: owner },
  })
  out.resolveAfterRevoke = await invokeHandler(mod.resolveLink, {
    params: { slug: link.body.slug },
  })

  out.deleteForbidden = await invokeHandler(mod.del, {
    params: { id: s1.body.id },
    session: { userId: userB },
  })
  out.deleteShare = await invokeHandler(mod.del, {
    params: { id: s1.body.id },
    session: { userId: owner },
  })
  out.readRoleBAfterDel = await invokeHandler(mod.read, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userB },
  })

  mod.setShareAdminAuthorizer(null)
  await pool.end()
  return out
}

async function runWikiPage() {
  const mod = await import('@molecule/api-resource-wiki-page')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-wiki-page')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const privSpace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const pubSpace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  await pool.query(
    `INSERT INTO "wiki_spaces" ("id", "owner_id", "name", "slug", "is_public", "visibility") VALUES ($1, $2, $3, $4, $5, $6)`,
    [privSpace, userA, 'Private Docs', 'private-docs', 0, 'private'],
  )
  await pool.query(
    `INSERT INTO "wiki_spaces" ("id", "owner_id", "name", "slug", "is_public", "visibility") VALUES ($1, $2, $3, $4, $5, $6)`,
    [pubSpace, userA, 'Public Docs', 'public-docs', 1, 'public'],
  )

  const router = mod.createWikiPageRouter()
  const out = {}

  out.unauthList = await invokeRouter(router, 'get', '/', { query: { space_id: privSpace } })
  out.missingSpace = await invokeRouter(router, 'get', '/', {
    query: {},
    session: { userId: userA },
  })
  out.badUuid = await invokeRouter(router, 'get', '/', {
    query: { space_id: 'not-a-uuid' },
    session: { userId: userA },
  })
  out.badCreate = await invokeRouter(router, 'post', '/', {
    body: { space_id: privSpace, title: '' },
    session: { userId: userA },
  })
  out.badSlug = await invokeRouter(router, 'post', '/', {
    body: { space_id: privSpace, title: 'Ok', slug: 'Bad_Slug!' },
    session: { userId: userA },
  })

  // Create hierarchy: root -> child -> grandchild in private space
  const root = await invokeRouter(router, 'post', '/', {
    body: {
      space_id: privSpace,
      title: 'Getting Started!',
      body: 'Welcome',
      is_published: true,
      position: 1,
    },
    session: { userId: userA },
  })
  out.root = root

  out.dupSlug = await invokeRouter(router, 'post', '/', {
    body: { space_id: privSpace, title: 'Another', slug: root.body.slug },
    session: { userId: userA },
  })

  const child = await invokeRouter(router, 'post', '/', {
    body: {
      space_id: privSpace,
      parent_id: root.body.id,
      title: 'Install Guide',
      body: 'Step 1',
      is_published: false,
      position: 2,
    },
    session: { userId: userA },
  })
  out.child = child

  const grandchild = await invokeRouter(router, 'post', '/', {
    body: {
      space_id: privSpace,
      parent_id: child.body.id,
      title: 'Linux Setup',
      body: 'Run apt',
      is_published: true,
      position: 3,
    },
    session: { userId: userA },
  })
  out.grandchild = grandchild

  out.invalidParent = await invokeRouter(router, 'post', '/', {
    body: {
      space_id: privSpace,
      parent_id: '99999999-9999-4999-8999-999999999999',
      title: 'Orphan',
    },
    session: { userId: userA },
  })

  // Cycle protection on PUT
  out.selfParent = await invokeRouter(router, 'put', '/:id', {
    params: { id: root.body.id },
    body: { parent_id: root.body.id },
    session: { userId: userA },
  })
  out.cycleParent = await invokeRouter(router, 'put', '/:id', {
    params: { id: root.body.id },
    body: { parent_id: grandchild.body.id },
    session: { userId: userA },
  })

  // Listing & filters
  out.listAll = await invokeRouter(router, 'get', '/', {
    query: { space_id: privSpace },
    session: { userId: userA },
  })
  out.listPublished = await invokeRouter(router, 'get', '/', {
    query: { space_id: privSpace, is_published: 'true' },
    session: { userId: userA },
  })
  out.listChildren = await invokeRouter(router, 'get', '/', {
    query: { space_id: privSpace, parent_id: root.body.id },
    session: { userId: userA },
  })
  out.listPrivateByB = await invokeRouter(router, 'get', '/', {
    query: { space_id: privSpace },
    session: { userId: userB },
  })

  // By slug & breadcrumbs
  out.bySlug = await invokeRouter(router, 'get', '/by-slug/:spaceId/:slug', {
    params: { spaceId: privSpace, slug: child.body.slug },
    session: { userId: userA },
  })
  out.breadcrumbs = await invokeRouter(router, 'get', '/:id/breadcrumbs', {
    params: { id: grandchild.body.id },
    session: { userId: userA },
  })
  out.readPrivateByB = await invokeRouter(router, 'get', '/:id', {
    params: { id: root.body.id },
    session: { userId: userB },
  })

  // Public space read by userB allowed, write by userB denied
  const pubPage = await invokeRouter(router, 'post', '/', {
    body: { space_id: pubSpace, title: 'Public Home', body: 'Hello world', is_published: true },
    session: { userId: userA },
  })
  out.pubPage = pubPage
  out.pubReadB = await invokeRouter(router, 'get', '/:id', {
    params: { id: pubPage.body.id },
    session: { userId: userB },
  })
  out.pubCreateB = await invokeRouter(router, 'post', '/', {
    body: { space_id: pubSpace, title: 'B Page' },
    session: { userId: userB },
  })
  out.pubUpdateB = await invokeRouter(router, 'put', '/:id', {
    params: { id: pubPage.body.id },
    body: { title: 'Hacked' },
    session: { userId: userB },
  })
  out.pubDeleteB = await invokeRouter(router, 'delete', '/:id', {
    params: { id: pubPage.body.id },
    session: { userId: userB },
  })

  // Update page & slug conflict
  out.updateChild = await invokeRouter(router, 'put', '/:id', {
    params: { id: child.body.id },
    body: { title: 'Install Guide Updated', slug: 'install-v2', is_published: true, position: 10 },
    session: { userId: userA },
  })
  out.updateSlugConflict = await invokeRouter(router, 'put', '/:id', {
    params: { id: child.body.id },
    body: { slug: root.body.slug },
    session: { userId: userA },
  })

  // Delete cascades to descendants
  out.deleteRoot = await invokeRouter(router, 'delete', '/:id', {
    params: { id: root.body.id },
    session: { userId: userA },
  })
  out.readGrandchildAfterDel = await invokeRouter(router, 'get', '/:id', {
    params: { id: grandchild.body.id },
    session: { userId: userA },
  })

  await pool.end()
  return out
}

async function runWorkspace() {
  const mod = await import('@molecule/api-resource-workspace')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-workspace')

  // Minimal users table required by acceptInvite email verification
  await pool.query('CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL)')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const userC = '33333333-3333-4333-8333-333333333333'
  await pool.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2)', [
    userA,
    'alice@example.com',
  ])
  await pool.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2)', [
    userB,
    'bob@example.com',
  ])
  await pool.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2)', [
    userC,
    'carol@example.com',
  ])

  const out = {}
  out.unauth = await invokeHandler(mod.create, { body: { name: 'Acme' } })
  out.badName = await invokeHandler(mod.create, { body: { name: '' }, session: { userId: userA } })
  out.badSlug = await invokeHandler(mod.create, {
    body: { name: 'Acme', slug: 'BAD SLUG' },
    session: { userId: userA },
  })

  const ws = await invokeHandler(mod.create, {
    body: { name: 'Acme Corp!' },
    session: { userId: userA },
  })
  out.ws = ws
  const wid = ws.body.id

  out.dupSlug = await invokeHandler(mod.create, {
    body: { name: 'Other', slug: ws.body.slug },
    session: { userId: userB },
  })

  out.listA = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })
  out.listB = await invokeHandler(mod.list, { query: {}, session: { userId: userB } })
  out.readA = await invokeHandler(mod.read, { params: { id: wid }, session: { userId: userA } })
  out.readB = await invokeHandler(mod.read, { params: { id: wid }, session: { userId: userB } })

  out.updateB = await invokeHandler(mod.update, {
    params: { id: wid },
    body: { name: 'Hacked' },
    session: { userId: userB },
  })
  out.updateA = await invokeHandler(mod.update, {
    params: { id: wid },
    body: { name: 'Acme Updated' },
    session: { userId: userA },
  })

  // Invite Bob as admin
  out.inviteNonMember = await invokeHandler(mod.invite, {
    params: { id: wid },
    body: { email: 'carol@example.com', role: 'member' },
    session: { userId: userB },
  })
  const invB = await invokeHandler(mod.invite, {
    params: { id: wid },
    body: { email: 'Bob@Example.com', role: 'admin' },
    session: { userId: userA },
  })
  out.invB = invB

  out.listInvitesA = await invokeHandler(mod.listInvites, {
    params: { id: wid },
    session: { userId: userA },
  })

  // Carol cannot accept Bob's invite (email mismatch)
  out.acceptWrongEmail = await invokeHandler(mod.accept, {
    body: { token: invB.body.token },
    session: { userId: userC },
  })
  out.acceptB = await invokeHandler(mod.accept, {
    body: { token: invB.body.token },
    session: { userId: userB },
  })
  out.acceptReplay = await invokeHandler(mod.accept, {
    body: { token: invB.body.token },
    session: { userId: userB },
  })

  // Admin Bob tries to invite Carol as owner -> escalation blocked; as member -> ok
  out.inviteEscalate = await invokeHandler(mod.invite, {
    params: { id: wid },
    body: { email: 'carol@example.com', role: 'owner' },
    session: { userId: userB },
  })
  const invC = await invokeHandler(mod.invite, {
    params: { id: wid },
    body: { email: 'carol@example.com', role: 'member' },
    session: { userId: userB },
  })
  out.invC = invC
  out.acceptC = await invokeHandler(mod.accept, {
    body: { token: invC.body.token },
    session: { userId: userC },
  })

  // Revoke flow
  const invRev = await invokeHandler(mod.invite, {
    params: { id: wid },
    body: { email: 'dave@example.com', role: 'member' },
    session: { userId: userA },
  })
  out.revokeInv = await invokeHandler(mod.revoke, {
    params: { id: wid, inviteId: invRev.body.id },
    session: { userId: userA },
  })

  out.listMembers = await invokeHandler(mod.listAll, {
    params: { id: wid },
    session: { userId: userC },
  })

  // Role updates: Bob (admin) cannot promote Carol to owner; Alice cannot demote herself (last owner)
  out.promoteEscalate = await invokeHandler(mod.updateRole, {
    params: { id: wid, userId: userC },
    body: { role: 'owner' },
    session: { userId: userB },
  })
  out.demoteLastOwner = await invokeHandler(mod.updateRole, {
    params: { id: wid, userId: userA },
    body: { role: 'admin' },
    session: { userId: userA },
  })
  out.removeLastOwner = await invokeHandler(mod.remove, {
    params: { id: wid, userId: userA },
    session: { userId: userA },
  })
  out.promoteC = await invokeHandler(mod.updateRole, {
    params: { id: wid, userId: userC },
    body: { role: 'admin' },
    session: { userId: userA },
  })
  out.removeC = await invokeHandler(mod.remove, {
    params: { id: wid, userId: userC },
    session: { userId: userB },
  })

  // Delete workspace: admin cannot, owner can
  out.deleteByAdmin = await invokeHandler(mod.del, {
    params: { id: wid },
    session: { userId: userB },
  })
  out.deleteByOwner = await invokeHandler(mod.del, {
    params: { id: wid },
    session: { userId: userA },
  })
  out.readAfterDel = await invokeHandler(mod.read, {
    params: { id: wid },
    session: { userId: userA },
  })
  out.listAAfterDel = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })

  await pool.end()
  return out
}

async function runVersionHistory() {
  const mod = await import('@molecule/api-resource-version-history')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-version-history')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const admin = '99999999-9999-4999-8999-999999999999'
  const out = {}

  mod.clearOwnershipResolvers()

  // Unauth and fail-closed default when no resolver is registered
  out.unauth = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { a: 1 } },
  })
  out.failClosed = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { a: 1 } },
    session: { userId: userA },
  })
  // Admin bypass succeeds even without resolver (via versionHistoryAdmin middleware / flag)
  const vAdmin = await invokeHandler(mod.create, {
    params: { resourceType: 'secret', resourceId: 's-1' },
    body: { snapshot: { k: 'v' }, reason: 'Admin init' },
    session: { userId: admin, role: 'admin' },
    locals: { versionHistoryAdmin: true },
  })
  out.vAdmin = vAdmin

  // Register ownership resolver for doc
  mod.registerOwnershipResolver(
    'doc',
    ({ resourceId, userId }) => resourceId === 'doc-1' && userId === userA,
  )

  out.badSnapshot = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { reason: 'x'.repeat(2001), snapshot: { a: 1 } },
    session: { userId: userA },
  })
  out.forbiddenCreate = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { title: 'Nope' } },
    session: { userId: userB },
  })

  const v1 = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { title: 'Draft', count: 1, tags: ['a', 'b'] }, reason: 'Initial' },
    session: { userId: userA },
  })
  out.v1 = v1

  const v2 = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { title: 'Published', count: 2, extra: true }, reason: 'Publish' },
    session: { userId: userA },
  })
  out.v2 = v2

  const v3 = await invokeHandler(mod.create, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    body: { snapshot: { title: 'Published', count: 2, extra: true } },
    session: { userId: userA },
  })
  out.v3 = v3

  out.listForbidden = await invokeHandler(mod.list, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userB },
  })
  out.listA = await invokeHandler(mod.list, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    query: { limit: '10', offset: '0' },
    session: { userId: userA },
  })
  out.countA = await invokeHandler(mod.versionCount, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userA },
  })
  out.readById = await invokeHandler(mod.read, {
    params: { versionId: v2.body.id },
    session: { userId: userA },
  })
  out.readByIdForbidden = await invokeHandler(mod.read, {
    params: { versionId: v2.body.id },
    session: { userId: userB },
  })
  out.readByNum = await invokeHandler(mod.readByNumber, {
    params: { resourceType: 'doc', resourceId: 'doc-1', version: '2' },
    session: { userId: userA },
  })
  out.readByNumBad = await invokeHandler(mod.readByNumber, {
    params: { resourceType: 'doc', resourceId: 'doc-1', version: 'abc' },
    session: { userId: userA },
  })
  out.readByNumMissing = await invokeHandler(mod.readByNumber, {
    params: { resourceType: 'doc', resourceId: 'doc-1', version: '99' },
    session: { userId: userA },
  })

  out.diffV1V2 = await invokeHandler(mod.diff, {
    params: { fromVersionId: v1.body.id, toVersionId: v2.body.id },
    session: { userId: userA },
  })
  out.diffCrossResource = await invokeHandler(mod.diff, {
    params: { fromVersionId: v1.body.id, toVersionId: vAdmin.body.id },
    session: { userId: admin, role: 'admin' },
    locals: { versionHistoryAdmin: true },
  })

  out.restoreForbidden = await invokeHandler(mod.restore, {
    params: { versionId: v1.body.id },
    body: {},
    session: { userId: userB },
  })
  out.restoreV1 = await invokeHandler(mod.restore, {
    params: { versionId: v1.body.id },
    body: { reason: 'Rollback to draft' },
    session: { userId: userA },
  })
  out.countAfterRestore = await invokeHandler(mod.versionCount, {
    params: { resourceType: 'doc', resourceId: 'doc-1' },
    session: { userId: userA },
  })

  out.jsonEqualChecks = [
    mod.jsonEqual({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }),
    mod.jsonEqual({ a: 1 }, { a: 2 }),
  ]

  mod.clearOwnershipResolvers()
  await pool.end()
  return out
}

const runners = {
  message: runMessage,
  thread: runThread,
  share: runShare,
  'wiki-page': runWikiPage,
  workspace: runWorkspace,
  'version-history': runVersionHistory,
}

if (!runners[kind]) {
  console.error(`Unknown kind: ${kind}`)
  process.exit(1)
}

const result = await runners[kind]()
process.stdout.write(JSON.stringify(result))
