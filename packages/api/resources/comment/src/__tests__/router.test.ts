import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import express, { type RequestHandler } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { bond, unbond } from '@molecule/api-bond'
import {
  create as dbCreate,
  findById,
  findMany,
  setPool,
  setStore,
  withTransaction,
} from '@molecule/api-database'
import * as pglite from '@molecule/api-database-pglite'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import { createArticleHandlers } from '../../../article/src/handlers/http.js'
import { createArticleRouter } from '../../../article/src/router.js'
import {
  checkArticleResourceAccess,
  createArticle,
  deleteArticle,
  getArticleBySlug,
  getFeed,
  hydrateArticles,
  migrateArticleCommentResourceIds,
  registerArticleResourceAccess,
  resolveArticleResourceId,
  updateArticle,
} from '../../../article/src/service.js'
import type { ArticleRow } from '../../../article/src/types.js'
import {
  authorizeCommentResource,
  canAccessCommentResource,
  clearResourceAccessPolicies,
  CommentResourceAccessError,
  registerResourceAccessPolicy,
  registerResourceIdResolver,
  registerResourceTypeAlias,
} from '../authorizers/index.js'
import { commentCount as portableCount } from '../handlers/count.js'
import { create as portableCreate } from '../handlers/create.js'
import { list as portableList } from '../handlers/list.js'
import { read as portableRead } from '../handlers/read.js'
import { replies as portableReplies } from '../handlers/replies.js'
import * as rootComment from '../index.js'
import {
  COMMENT_LIMITS,
  createComment,
  createCommentSchema,
  deleteComment,
  getCommentById,
  getCommentCount,
  getCommentsByResource,
  getReplies,
  updateComment,
  updateCommentSchema,
} from '../index.js'
import { createCommentRouter, type CreateCommentRouterOptions } from '../router.js'

async function mountCommentRouter(options?: CreateCommentRouterOptions) {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const uid = req.header('x-test-user')
    if (uid) res.locals.session = { userId: uid }
    next()
  })
  app.use(createCommentRouter(options))

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const call = async (path: string, method = 'GET', userId?: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(userId ? { 'x-test-user': userId } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    const isJson = response.headers.get('content-type')?.includes('application/json') ?? false
    return {
      status: response.status,
      body: text && isJson ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    }
  }

  const close = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  return { baseUrl, call, close }
}

describe('createCommentRouter', () => {
  let dir: string
  let pool: ReturnType<typeof createPool>
  let previousPath: string | undefined
  let cleanups: Array<() => Promise<void>>

  beforeEach(async () => {
    cleanups = []
    unbond('rate-limit')
    clearResourceAccessPolicies()
    dir = mkdtempSync(join(tmpdir(), 'comment-router-factory-'))
    const migrations = join(dir, 'migrations')
    mkdirSync(migrations)
    const setup = new URL('../__setup__/', import.meta.url)
    readdirSync(setup)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((file, idx) => {
        copyFileSync(new URL(file, setup), join(migrations, `${idx + 1}-${file}`))
      })
    const dbPath = join(dir, 'test.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    await createMigrator(migrations)()
    pool = createPool({ path: dbPath })
    setPool(pool)
    setStore(createStore(pool))
  })

  afterEach(async () => {
    unbond('rate-limit')
    clearResourceAccessPolicies()
    for (const close of cleanups) await close()
    await pool.end()
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  })

  async function start(options?: CreateCommentRouterOptions) {
    const mounted = await mountCommentRouter(options)
    cleanups.push(mounted.close)
    return mounted
  }

  it('rejects unauthenticated POST with 401 when allowGuestComments is false (default)', async () => {
    const { call } = await start()
    const res = await call('/article/post-1/comments', 'POST', undefined, {
      body: 'Hello',
      authorName: 'Guest',
    })
    expect(res.status).toBe(401)
  })

  it('supports allowGuestComments: true, requires authorName for guests, and prevents signed-in spoofing', async () => {
    const { call } = await start({ allowGuestComments: true })

    // Guest without authorName -> 400.
    const missingName = await call('/article/post-1/comments', 'POST', undefined, {
      body: 'Anonymous note',
    })
    expect(missingName.status).toBe(400)

    // Guest with blank authorName -> 400.
    const blankName = await call('/article/post-1/comments', 'POST', undefined, {
      body: 'Anonymous note',
      authorName: '   ',
    })
    expect(blankName.status).toBe(400)

    // Guest with valid authorName -> 201, sequential number, userId null.
    const guest = await call('/article/post-1/comments', 'POST', undefined, {
      body: 'Great article!',
      authorName: '  Jane Reader  ',
    })
    expect(guest.status).toBe(201)
    expect(guest.body).toMatchObject({
      body: 'Great article!',
      userId: null,
      authorName: 'Jane Reader',
      number: 1,
    })

    // Signed-in caller passing authorName ALWAYS posts under their account (authorName ignored).
    const authed = await call('/article/post-1/comments', 'POST', 'user-42', {
      body: 'Signed in reply',
      authorName: 'Spoofed Admin',
    })
    expect(authed.status).toBe(201)
    expect(authed.body).toMatchObject({
      body: 'Signed in reply',
      userId: 'user-42',
      number: 2,
    })
    expect(authed.body?.authorName ?? null).toBeNull()
  })

  it('enforces allowedResourceTypes across resource-scoped and single-comment routes', async () => {
    const { call } = await start({ allowedResourceTypes: ['article'] })

    const allowedPost = await call('/article/a-1/comments', 'POST', 'user-1', {
      body: 'Allowed comment',
    })
    expect(allowedPost.status).toBe(201)

    // Unlisted resourceType rejected with 400 on resource-scoped endpoints.
    expect((await call('/secret/s-1/comments', 'POST', 'user-1', { body: 'Nope' })).status).toBe(
      400,
    )
    expect((await call('/secret/s-1/comments')).status).toBe(400)
    expect((await call('/secret/s-1/comments/count')).status).toBe(400)

    // Comment stored directly under an unlisted resourceType is hidden (404) on single-comment routes.
    const hidden = await createComment('secret', 's-1', 'user-1', { body: 'Hidden comment' })
    expect((await call(`/comments/${hidden.id}`)).status).toBe(404)
    expect((await call(`/comments/${hidden.id}/replies`)).status).toBe(404)
    expect((await call(`/comments/${hidden.id}`, 'PUT', 'user-1', { body: 'Edit' })).status).toBe(
      404,
    )
    expect((await call(`/comments/${hidden.id}`, 'DELETE', 'user-1')).status).toBe(404)
  })

  it('handles resourceTypePattern (including stateful regex flags), defaultLimit, replies, count, and custom schemas', async () => {
    const { call } = await start({
      resourceTypePattern: /^blog_[a-z]+$/g,
      defaultLimit: 2,
      createSchema: createCommentSchema.extend({
        body: z.string().trim().min(5).max(500),
      }),
      updateSchema: updateCommentSchema.extend({
        body: z.string().trim().min(5).max(500),
      }),
    })

    // Custom pattern rejects non-matching types and works statelessly across repeated calls.
    expect((await call('/article/1/comments', 'POST', 'u1', { body: 'Valid body' })).status).toBe(
      400,
    )
    expect((await call('/blog_post/1/comments', 'POST', 'u1', { body: 'Hi' })).status).toBe(400)

    const c1 = await call('/blog_post/1/comments', 'POST', 'u1', { body: 'First comment' })
    const c2 = await call('/blog_post/1/comments', 'POST', 'u1', { body: 'Second comment' })
    const c3 = await call('/blog_post/1/comments', 'POST', 'u1', { body: 'Third comment' })
    expect(c1.status).toBe(201)
    expect(c2.status).toBe(201)
    expect(c3.status).toBe(201)

    const parentId = c1.body?.id as string
    const reply = await call('/blog_post/1/comments', 'POST', 'u2', {
      body: 'Nested reply',
      parentId,
    })
    expect(reply.status).toBe(201)

    // defaultLimit: 2 applied when ?limit= is omitted.
    const page = await call('/blog_post/1/comments')
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({ total: 3, limit: 2, offset: 0 })
    expect((page.body?.data as unknown[]).length).toBe(2)

    // Count includes replies.
    const countRes = await call('/blog_post/1/comments/count')
    expect(countRes.status).toBe(200)
    expect(countRes.body).toEqual({ count: 4 })

    // Replies endpoint returns the nested reply.
    const replies = await call(`/comments/${parentId}/replies`)
    expect(replies.status).toBe(200)
    expect(replies.body).toMatchObject({ total: 1, limit: 2 })

    // Custom updateSchema enforced.
    expect((await call(`/comments/${parentId}`, 'PUT', 'u1', { body: 'No' })).status).toBe(400)
    const edited = await call(`/comments/${parentId}`, 'PUT', 'u1', { body: 'Updated body text' })
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ body: 'Updated body text' })
  })

  it('enforces fail-closed access policies, parent-owner moderation delete, and rate limiting', async () => {
    registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
      if (resourceId === 'pub-1') {
        if (action === 'moderate') return viewerId === 'author-1'
        return true
      }
      if (resourceId === 'draft-1') {
        if (action === 'create') return false
        return viewerId === 'author-1'
      }
      return false
    })

    const { call } = await start({ allowGuestComments: true })

    // Unregistered resourceType fails closed with 404.
    expect((await call('/unknown/1/comments')).status).toBe(404)
    expect((await call('/unknown/1/comments/count')).status).toBe(404)
    expect((await call('/unknown/1/comments', 'POST', 'u1', { body: 'Denied' })).status).toBe(404)

    // Creating on a draft parent maps CommentResourceAccessError -> 404.
    expect(
      (await call('/article/draft-1/comments', 'POST', 'author-1', { body: 'No draft comments' }))
        .status,
    ).toBe(404)

    // Guest comment on published article can be deleted by parent author (204) but not by stranger (403).
    const guest = await call('/article/pub-1/comments', 'POST', undefined, {
      body: 'Guest note',
      authorName: 'Reader',
    })
    expect(guest.status).toBe(201)
    const guestId = guest.body?.id as string

    expect((await call(`/comments/${guestId}`, 'DELETE', 'stranger')).status).toBe(403)
    expect((await call(`/comments/${guestId}`, 'DELETE', 'author-1')).status).toBe(204)

    // Default rateLimit: true returns 429 when bonded limiter denies.
    const consume = vi.fn().mockResolvedValue({
      allowed: false,
      total: 1,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
      retryAfter: 30,
    })
    bond('rate-limit', { consume })

    expect(
      (await call('/article/pub-1/comments', 'POST', 'u1', { body: 'Throttled' })).status,
    ).toBe(429)

    // rateLimit: false bypasses the bonded limiter.
    const unlimited = await start({ rateLimit: false })
    expect(
      (await unlimited.call('/article/pub-1/comments', 'POST', 'u1', { body: 'Not throttled' }))
        .status,
    ).toBe(201)

    // Custom RequestHandler runs on write routes.
    const customSpy = vi.fn<RequestHandler>((_req, _res, next) => next())
    const custom = await start({ rateLimit: customSpy })
    expect(
      (await custom.call('/article/pub-1/comments', 'POST', 'u1', { body: 'Custom RL' })).status,
    ).toBe(201)
    expect(customSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the root entry point free of Express router exports (M7)', () => {
    expect('createCommentRouter' in rootComment).toBe(false)
  })

  it('rejects cross-resource, unpublished-resource, outside-allowlist, and missing parentId replies (H1)', async () => {
    registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
      if (resourceId === 'pub-a' || resourceId === 'pub-b') return true
      if (resourceId === 'draft-a') return action === 'read' && viewerId === 'author-1'
      return false
    })
    registerResourceAccessPolicy('secret', () => true)

    const { call } = await start({ allowedResourceTypes: ['article'] })

    const parentOnA = await call('/article/pub-a/comments', 'POST', 'u1', {
      body: 'Parent on A',
    })
    expect(parentOnA.status).toBe(201)
    const parentIdA = parentOnA.body?.id as string

    // Cross-resource reply (resource B pointing to parent on resource A) -> 400.
    const crossId = await call('/article/pub-b/comments', 'POST', 'u2', {
      body: 'Cross resource reply',
      parentId: parentIdA,
    })
    expect(crossId.status).toBe(400)
    expect(crossId.body).toMatchObject({ errorKey: 'comment.error.invalidParent' })

    // Missing parentId -> 400 with the exact same error key (no existence oracle).
    const missingParent = await call('/article/pub-a/comments', 'POST', 'u2', {
      body: 'Orphan reply',
      parentId: randomUUID(),
    })
    expect(missingParent.status).toBe(400)
    expect(missingParent.body).toMatchObject({ errorKey: 'comment.error.invalidParent' })

    // Parent on a resource outside allowedResourceTypes cannot be attached from an allowed resource.
    const secretParent = await createComment('secret', 's-1', 'u1', { body: 'Secret parent' })
    const crossType = await call('/article/pub-a/comments', 'POST', 'u2', {
      body: 'Cross type reply',
      parentId: secretParent.id,
    })
    expect(crossType.status).toBe(400)
    expect(crossType.body).toMatchObject({ errorKey: 'comment.error.invalidParent' })

    // Replying to a comment on an unpublished resource -> 404 (denied by access policy).
    const unpublishedReply = await call('/article/draft-a/comments', 'POST', 'author-1', {
      body: 'Reply on draft',
      parentId: parentIdA,
    })
    expect(unpublishedReply.status).toBe(404)

    // Same-resource reply succeeds.
    const validReply = await call('/article/pub-a/comments', 'POST', 'u2', {
      body: 'Legit reply on A',
      parentId: parentIdA,
    })
    expect(validReply.status).toBe(201)
    expect((await call(`/comments/${parentIdA}/replies`)).body).toMatchObject({ total: 1 })

    // Even direct raw SQL inserts with cross-resource parentId are blocked by the composite FK.
    await expect(
      pool.query(
        `INSERT INTO "comments" ("id", "resourceType", "resourceId", "userId", "parentId", "body")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), 'article', 'pub-b', 'u2', parentIdA, 'Direct SQL cross-resource'],
      ),
    ).rejects.toThrow(/foreign key/i)
  })

  it('scopes getReplies/count to parent resource and never cascades deletes across resources on legacy schemas (H1)', async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'comment-legacy-fk-'))
    const legacyMigrations = join(legacyDir, 'migrations')
    mkdirSync(legacyMigrations)
    // Legacy single-column FK schema (before composite FK hardening) to prove service defense-in-depth.
    writeFileSync(
      join(legacyMigrations, '01_comments.sql'),
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
        "resourceType" VARCHAR(255) NOT NULL,
        "resourceId" VARCHAR(255) NOT NULL,
        "userId" UUID,
        "authorName" VARCHAR(120),
        "parentId" UUID REFERENCES "comments"("id") ON DELETE CASCADE,
        "body" TEXT NOT NULL,
        "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    )
    copyFileSync(
      new URL('../__setup__/comment_numbers.sql', import.meta.url),
      join(legacyMigrations, '02_comment_numbers.sql'),
    )
    const legacyDb = join(legacyDir, 'legacy.db')
    const savedPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = legacyDb
    let legacyPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(legacyMigrations)()
      legacyPool = createPool({ path: legacyDb })
      setPool(legacyPool)
      setStore(createStore(legacyPool))

      const parentA = await createComment('article', 'res-a', 'u1', { body: 'Parent on A' })
      const legitReply = await createComment('article', 'res-a', 'u2', {
        body: 'Same-resource reply',
        parentId: parentA.id,
      })
      // Simulate pre-existing cross-resource reply in a legacy DB.
      const rogueReplyId = randomUUID()
      await dbCreate('comments', {
        id: rogueReplyId,
        resourceType: 'secret',
        resourceId: 'private-b',
        userId: 'u3',
        parentId: parentA.id,
        body: 'Private reply on another resource',
        editedAt: null,
      })

      // getReplies and HTTP replies exclude the cross-resource row from both data and total.
      const serviceReplies = await getReplies(parentA.id)
      expect(serviceReplies.total).toBe(1)
      expect(serviceReplies.data.map((r) => r.id)).toEqual([legitReply.id])

      const mounted = await mountCommentRouter({ allowedResourceTypes: ['article'] })
      cleanups.push(mounted.close)
      const httpReplies = await mounted.call(`/comments/${parentA.id}/replies`)
      expect(httpReplies.status).toBe(200)
      expect(httpReplies.body).toMatchObject({ total: 1 })
      expect((httpReplies.body?.data as Array<{ id: string }>).map((r) => r.id)).toEqual([
        legitReply.id,
      ])

      // Deleting parentA removes legitReply (same resource) but detaches rogueReplyId instead of cascading it.
      expect(await deleteComment(parentA.id, 'u1')).toBe(true)
      expect(await findById('comments', legitReply.id)).toBeNull()
      const survivingRogue = await findById<{ id: string; parentId: string | null }>(
        'comments',
        rogueReplyId,
      )
      expect(survivingRogue).toMatchObject({ id: rogueReplyId, parentId: null })
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      if (legacyPool) await legacyPool.end()
      rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  it('resolves article slugs to immutable UUIDs so slug reuse never transfers comment ownership (H2)', async () => {
    const comboDir = mkdtempSync(join(tmpdir(), 'article-comment-h2-'))
    const comboMigrations = join(comboDir, 'migrations')
    mkdirSync(comboMigrations)
    const articleSetup = new URL('../../../article/src/__setup__/', import.meta.url)
    const commentSetup = new URL('../__setup__/', import.meta.url)
    const sqlFiles = [
      ...readdirSync(articleSetup)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => new URL(f, articleSetup)),
      ...readdirSync(commentSetup)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => new URL(f, commentSetup)),
    ]
    sqlFiles.forEach((src, idx) => {
      copyFileSync(src, join(comboMigrations, `${idx + 1}-${src.pathname.split('/').pop()}`))
    })
    const comboDb = join(comboDir, 'combo.db')
    const savedPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = comboDb
    let comboPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(comboMigrations)()
      comboPool = createPool({ path: comboDb })
      setPool(comboPool)
      setStore(createStore(comboPool))

      registerArticleResourceAccess(true)
      const mounted = await mountCommentRouter({ allowedResourceTypes: ['article'] })
      cleanups.push(mounted.close)

      const alice = randomUUID()
      const bob = randomUUID()
      const reader = randomUUID()

      const articleA = await createArticle(alice, {
        title: 'Shared Slug Topic',
        body: 'Original content by Alice',
        status: 'published',
      })
      expect(articleA.slug).toBe('shared-slug-topic')

      // Post comment and reply using the mutable slug.
      const commentOnA = await mounted.call(`/article/${articleA.slug}/comments`, 'POST', reader, {
        body: 'Comment on Alice article',
      })
      expect(commentOnA.status).toBe(201)
      expect(commentOnA.body?.resourceId).toBe(articleA.id)

      const replyOnA = await mounted.call(`/article/${articleA.slug}/comments`, 'POST', reader, {
        body: 'Reply on Alice article',
        parentId: commentOnA.body?.id,
      })
      expect(replyOnA.status).toBe(201)
      expect(replyOnA.body?.resourceId).toBe(articleA.id)

      // Both slug and UUID queries return Alice's comments.
      expect((await mounted.call(`/article/${articleA.slug}/comments/count`)).body).toEqual({
        count: 2,
      })
      expect((await mounted.call(`/article/${articleA.id}/comments/count`)).body).toEqual({
        count: 2,
      })

      // Also seed a legacy slug-keyed comment row to verify updateArticle migrates it before freeing the slug.
      const legacyRowId = randomUUID()
      await dbCreate('comments', {
        id: legacyRowId,
        resourceType: 'article',
        resourceId: articleA.slug,
        userId: reader,
        parentId: null,
        body: 'Legacy slug comment',
        editedAt: null,
      })

      // Alice renames article A (preserveSlug: false), freeing 'shared-slug-topic'.
      const renamed = await updateArticle(articleA.slug, alice, {
        title: 'Renamed Alice Article',
        preserveSlug: false,
      })
      expect(renamed.status).toBe('ok')
      if (renamed.status !== 'ok') return
      expect(renamed.article.slug).toBe('renamed-alice-article')

      // Bob publishes a brand-new article reusing the old slug 'shared-slug-topic'.
      const articleB = await createArticle(bob, {
        title: 'Shared Slug Topic',
        body: 'Brand new article by Bob',
        status: 'published',
      })
      expect(articleB.slug).toBe('shared-slug-topic')
      expect(articleB.id).not.toBe(articleA.id)

      // Bob's new article has ZERO comments; Alice's article still has all 3 (including migrated legacy row).
      expect((await mounted.call(`/article/${articleB.slug}/comments`)).body).toMatchObject({
        total: 0,
        data: [],
      })
      expect((await mounted.call(`/article/${articleB.slug}/comments/count`)).body).toEqual({
        count: 0,
      })
      expect((await mounted.call(`/article/${renamed.article.slug}/comments/count`)).body).toEqual({
        count: 3,
      })
      expect((await findById<{ resourceId: string }>('comments', legacyRowId))?.resourceId).toBe(
        articleA.id,
      )

      // Bob cannot moderate/delete Alice's comment.
      expect(
        (await mounted.call(`/comments/${commentOnA.body?.id as string}`, 'DELETE', bob)).status,
      ).toBe(403)

      // Deleting Alice's original article cascades all its comments cleanly.
      expect((await deleteArticle(renamed.article.slug, alice)).status).toBe('ok')
      expect(await findById('comments', commentOnA.body?.id as string)).toBeNull()
      expect(await findById('comments', replyOnA.body?.id as string)).toBeNull()
      expect(await findById('comments', legacyRowId)).toBeNull()

      // Verify migrateArticleCommentResourceIds migrates both legacy slug rows and plural alias rows.
      const articleC = await createArticle(alice, {
        title: 'Backfill Target',
        body: 'Body',
        status: 'published',
      })
      const unmigratedSlugId = randomUUID()
      const unmigratedPluralUuidId = randomUUID()
      await dbCreate('comments', {
        id: unmigratedSlugId,
        resourceType: 'articles',
        resourceId: articleC.slug,
        userId: reader,
        parentId: null,
        body: 'Old plural slug comment',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: unmigratedPluralUuidId,
        resourceType: 'articles',
        resourceId: articleC.id,
        userId: reader,
        parentId: null,
        body: 'Old plural UUID comment',
        editedAt: null,
      })
      expect(await migrateArticleCommentResourceIds()).toBe(2)
      expect(
        await findById<{ resourceType: string; resourceId: string }>('comments', unmigratedSlugId),
      ).toMatchObject({ resourceType: 'article', resourceId: articleC.id })
      expect(
        await findById<{ resourceType: string; resourceId: string }>(
          'comments',
          unmigratedPluralUuidId,
        ),
      ).toMatchObject({ resourceType: 'article', resourceId: articleC.id })

      // Singular and plural aliases ('article' and 'articles') converge onto ONE unified thread.
      const dualMount = await mountCommentRouter({ allowedResourceTypes: ['article', 'articles'] })
      cleanups.push(dualMount.close)
      const articleD = await createArticle(alice, {
        title: 'Unified Alias Thread',
        body: 'Body',
        status: 'published',
      })
      const viaPlural = await dualMount.call(
        `/articles/${articleD.slug}/comments`,
        'POST',
        reader,
        {
          body: 'Posted via plural slug',
        },
      )
      expect(viaPlural.status).toBe(201)
      expect(viaPlural.body).toMatchObject({ resourceType: 'article', resourceId: articleD.id })
      const viaPluralId = viaPlural.body?.id as string
      expect(viaPluralId).toBeTruthy()

      const replyViaSingular = await dualMount.call(
        `/article/${articleD.id}/comments`,
        'POST',
        reader,
        {
          body: 'Reply via singular UUID',
          parentId: viaPluralId,
        },
      )
      expect(replyViaSingular.status).toBe(201)
      expect(replyViaSingular.body).toMatchObject({
        resourceType: 'article',
        resourceId: articleD.id,
      })

      for (const url of [
        `/article/${articleD.slug}/comments/count`,
        `/articles/${articleD.slug}/comments/count`,
        `/article/${articleD.id}/comments/count`,
        `/articles/${articleD.id}/comments/count`,
      ]) {
        expect((await dualMount.call(url)).body).toEqual({ count: 2 })
      }
      const listedViaPlural = await dualMount.call(`/articles/${articleD.slug}/comments`)
      expect(listedViaPlural.body).toMatchObject({ total: 1 })
      expect((listedViaPlural.body?.data as Array<{ id: string }>)[0]?.id).toBe(viaPluralId)

      // Portable createArticleHandlers() protects draft comments and canonicalizes slugs on cold import (M8).
      clearResourceAccessPolicies()
      const { createArticleHandlers } = await import('../../../article/src/handlers/http.js')
      createArticleHandlers()
      const draftArticle = await createArticle(alice, {
        title: 'Portable Draft Protected',
        body: 'Secret draft',
        status: 'draft',
      })
      expect(
        (
          await dualMount.call(`/article/${draftArticle.slug}/comments`, 'POST', reader, {
            body: 'Blocked on draft',
          })
        ).status,
      ).toBe(404)
      expect(
        (await dualMount.call(`/article/${draftArticle.slug}/comments`, 'GET', reader)).status,
      ).toBe(404)
      expect(
        (await dualMount.call(`/article/${draftArticle.slug}/comments`, 'GET', alice)).status,
      ).toBe(200)
      const viaPortableCanonical = await dualMount.call(
        `/article/${articleD.slug}/comments`,
        'POST',
        reader,
        { body: 'Canonicalized after portable handler init' },
      )
      expect(viaPortableCanonical.status).toBe(201)
      expect(viaPortableCanonical.body).toMatchObject({
        resourceType: 'article',
        resourceId: articleD.id,
      })

      // Custom policy registered BEFORE or AFTER registerArticleResourceAccess preserves canonical UUID resolution,
      // AND a deny-all 'article' policy blocks BOTH singular 'article' AND plural 'articles' requests (H2).
      const customAllowAll = vi.fn(() => true)
      registerResourceAccessPolicy('article', customAllowAll)
      const withCustomAfter = await dualMount.call(
        `/article/${articleD.slug}/comments`,
        'POST',
        reader,
        { body: 'Custom policy after article registration' },
      )
      expect(withCustomAfter.status).toBe(201)
      expect(withCustomAfter.body?.resourceId).toBe(articleD.id)
      expect(customAllowAll).toHaveBeenCalledWith(
        expect.objectContaining({ resourceId: articleD.id }),
      )

      const denyAllAfter = vi.fn(() => false)
      registerResourceAccessPolicy('article', denyAllAfter)
      expect((await dualMount.call(`/article/${articleD.id}/comments`)).status).toBe(404)
      expect((await dualMount.call(`/articles/${articleD.id}/comments`)).status).toBe(404)
      expect((await dualMount.call(`/articles/${articleD.slug}/comments`)).status).toBe(404)
      expect(
        (
          await dualMount.call(`/articles/${articleD.slug}/comments`, 'POST', reader, {
            body: 'No',
          })
        ).status,
      ).toBe(404)

      clearResourceAccessPolicies()
      const denyAllBefore = vi.fn(() => false)
      registerResourceAccessPolicy('article', denyAllBefore)
      registerArticleResourceAccess()
      expect((await dualMount.call(`/article/${articleD.id}/comments`)).status).toBe(404)
      expect((await dualMount.call(`/articles/${articleD.id}/comments`)).status).toBe(404)
      expect((await dualMount.call(`/articles/${articleD.slug}/comments`)).status).toBe(404)

      clearResourceAccessPolicies()
      const customBefore = vi.fn(() => true)
      registerResourceAccessPolicy('article', customBefore)
      registerArticleResourceAccess()
      const withCustomBefore = await dualMount.call(
        `/article/${articleD.slug}/comments`,
        'POST',
        reader,
        { body: 'Custom policy before article registration' },
      )
      expect(withCustomBefore.status).toBe(201)
      expect(withCustomBefore.body?.resourceId).toBe(articleD.id)
      expect(customBefore).toHaveBeenCalledWith(
        expect.objectContaining({ resourceId: articleD.id }),
      )
    } finally {
      clearResourceAccessPolicies()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      if (comboPool) await comboPool.end()
      rmSync(comboDir, { recursive: true, force: true })
    }
  })

  it('enforces draft privacy on cold portable comment handlers BEFORE any article handler is created without mutating legacy rows on read (M8, H2)', async () => {
    const coldDir = mkdtempSync(join(tmpdir(), 'cold-portable-m8-h2-'))
    const coldMigrations = join(coldDir, 'migrations')
    mkdirSync(coldMigrations)
    const articleSetup = new URL('../../../article/src/__setup__/', import.meta.url)
    const commentSetup = new URL('../__setup__/', import.meta.url)
    const sqlFiles = [
      ...readdirSync(articleSetup)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => new URL(f, articleSetup)),
      ...readdirSync(commentSetup)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => new URL(f, commentSetup)),
    ]
    sqlFiles.forEach((src, idx) => {
      copyFileSync(src, join(coldMigrations, `${idx + 1}-${src.pathname.split('/').pop()}`))
    })
    const coldDb = join(coldDir, 'cold.db')
    const savedPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = coldDb
    let coldPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(coldMigrations)()
      coldPool = createPool({ path: coldDb })
      setPool(coldPool)
      setStore(createStore(coldPool))

      // ZERO policies registered; createArticleHandlers() and createArticleRouter() are NEVER called.
      clearResourceAccessPolicies()

      const alice = randomUUID()
      const reader = randomUUID()
      const draft = await createArticle(alice, {
        title: 'Cold Secret Draft',
        body: 'Hidden until published',
        status: 'draft',
      })
      const published = await createArticle(alice, {
        title: 'Pre-Upgrade Published Post',
        body: 'Published post with legacy comments',
        status: 'published',
      })

      // Seed a draft comment + reply and legacy pre-upgrade slug/plural comments directly in SQLite.
      const draftCommentId = randomUUID()
      const draftReplyId = randomUUID()
      await dbCreate('comments', {
        id: draftCommentId,
        resourceType: 'article',
        resourceId: draft.id,
        userId: alice,
        parentId: null,
        body: 'Author private draft note',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: draftReplyId,
        resourceType: 'article',
        resourceId: draft.id,
        userId: alice,
        parentId: draftCommentId,
        body: 'Author private draft reply',
        editedAt: null,
      })
      const legacySlugCommentId = randomUUID()
      const legacyPluralCommentId = randomUUID()
      await dbCreate('comments', {
        id: legacySlugCommentId,
        resourceType: 'article',
        resourceId: published.slug,
        userId: reader,
        parentId: null,
        body: 'Legacy slug comment',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: legacyPluralCommentId,
        resourceType: 'articles',
        resourceId: published.id,
        userId: reader,
        parentId: null,
        body: 'Legacy plural comment',
        editedAt: null,
      })

      // Switch to a brand-new DataStore instance simulating a fresh production boot.
      setStore(createStore(coldPool))

      const makeRes = (userId?: string) => {
        const r = {
          statusCode: 200,
          body: undefined as unknown,
          locals: userId ? { session: { userId } } : {},
          status(code: number) {
            r.statusCode = code
            return r
          },
          json(body: unknown) {
            r.body = body
            return r
          },
          end() {
            return r
          },
        }
        return r
      }

      // Anonymous portable comment requests against the draft article MUST all return 404.
      const anonList = makeRes()
      await portableList(
        { params: { resourceType: 'article', resourceId: draft.id }, query: {} } as never,
        anonList as never,
      )
      expect(anonList.statusCode).toBe(404)

      const anonCount = makeRes()
      await portableCount(
        { params: { resourceType: 'article', resourceId: draft.slug }, query: {} } as never,
        anonCount as never,
      )
      expect(anonCount.statusCode).toBe(404)

      const anonRead = makeRes()
      await portableRead(
        { params: { commentId: draftCommentId }, query: {} } as never,
        anonRead as never,
      )
      expect(anonRead.statusCode).toBe(404)

      const anonReplies = makeRes()
      await portableReplies(
        { params: { commentId: draftCommentId }, query: {} } as never,
        anonReplies as never,
      )
      expect(anonReplies.statusCode).toBe(404)

      const createOnDraft = makeRes(alice)
      await portableCreate(
        {
          params: { resourceType: 'article', resourceId: draft.slug },
          body: { body: 'No commenting on drafts' },
          query: {},
        } as never,
        createOnDraft as never,
      )
      expect(createOnDraft.statusCode).toBe(404)

      // Draft author can still read their own draft's comments.
      const authorList = makeRes(alice)
      await portableList(
        { params: { resourceType: 'article', resourceId: draft.id }, query: {} } as never,
        authorList as never,
      )
      expect(authorList.statusCode).toBe(200)
      expect(authorList.body).toMatchObject({ total: 1 })

      // Read paths must NEVER silently mutate legacy rows in the database; explicit opt-in
      // migrateArticleCommentResourceIds() upgrades them when requested.
      const beforeMigrateList = makeRes()
      await portableList(
        { params: { resourceType: 'article', resourceId: published.slug }, query: {} } as never,
        beforeMigrateList as never,
      )
      expect(beforeMigrateList.statusCode).toBe(200)
      expect(
        await findById<{ resourceType: string; resourceId: string }>(
          'comments',
          legacySlugCommentId,
        ),
      ).toMatchObject({ resourceType: 'article', resourceId: published.slug })
      expect(
        await findById<{ resourceType: string; resourceId: string }>(
          'comments',
          legacyPluralCommentId,
        ),
      ).toMatchObject({ resourceType: 'articles', resourceId: published.id })

      expect(await migrateArticleCommentResourceIds()).toBe(2)

      const pubList = makeRes()
      await portableList(
        { params: { resourceType: 'article', resourceId: published.slug }, query: {} } as never,
        pubList as never,
      )
      expect(pubList.statusCode).toBe(200)
      expect(pubList.body).toMatchObject({ total: 2 })
      expect(
        await findById<{ resourceType: string; resourceId: string }>(
          'comments',
          legacySlugCommentId,
        ),
      ).toMatchObject({ resourceType: 'article', resourceId: published.id })
      expect(
        await findById<{ resourceType: string; resourceId: string }>(
          'comments',
          legacyPluralCommentId,
        ),
      ).toMatchObject({ resourceType: 'article', resourceId: published.id })
    } finally {
      clearResourceAccessPolicies()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      if (coldPool) await coldPool.end()
      rmSync(coldDir, { recursive: true, force: true })
    }
  })

  it('detaches unrelated cross-resource replies past the 10,000-row cap when deleting a parent comment on a legacy schema (H1)', async () => {
    const bigDir = mkdtempSync(join(tmpdir(), 'comment-big-legacy-h1-'))
    const bigMigrations = join(bigDir, 'migrations')
    mkdirSync(bigMigrations)
    writeFileSync(
      join(bigMigrations, '01_comments.sql'),
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
        "resourceType" VARCHAR(255) NOT NULL,
        "resourceId" VARCHAR(255) NOT NULL,
        "userId" UUID,
        "authorName" VARCHAR(120),
        "parentId" UUID REFERENCES "comments"("id") ON DELETE CASCADE,
        "body" TEXT NOT NULL,
        "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    )
    copyFileSync(
      new URL('../__setup__/comment_numbers.sql', import.meta.url),
      join(bigMigrations, '02_comment_numbers.sql'),
    )
    const bigDb = join(bigDir, 'big.db')
    const savedPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = bigDb
    let bigPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(bigMigrations)()
      bigPool = createPool({ path: bigDb })
      setPool(bigPool)
      setStore(createStore(bigPool))

      const parentId = '00000000-0000-4000-8000-000000000000'
      await dbCreate('comments', {
        id: parentId,
        resourceType: 'article',
        resourceId: 'res-a',
        userId: 'u1',
        parentId: null,
        body: 'Root comment',
        editedAt: null,
      })
      await bigPool.query(
        `WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10005
        ) INSERT INTO "comments" ("id", "resourceType", "resourceId", "userId", "parentId", "body")
          SELECT printf('00000000-0000-4000-8000-%012d', n), 'article', 'res-a', 'u2', $1, 'reply ' || n FROM seq`,
        [parentId],
      )
      const rogueReplyId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
      await dbCreate('comments', {
        id: rogueReplyId,
        resourceType: 'secret',
        resourceId: 'other-res',
        userId: 'u3',
        parentId,
        body: 'Cross-resource reply past 10k cap',
        editedAt: null,
      })

      expect(await deleteComment(parentId, 'u1')).toBe(true)
      expect(await findById('comments', parentId)).toBeNull()
      expect(await findById('comments', rogueReplyId)).toMatchObject({
        id: rogueReplyId,
        resourceType: 'secret',
        resourceId: 'other-res',
        parentId: null,
      })
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      if (bigPool) await bigPool.end()
      rmSync(bigDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('supports standalone PostgreSQL (PGlite) article rename and delete without 25P02 aborted transactions (H2)', async () => {
    const pgDir = mkdtempSync(join(tmpdir(), 'article-pglite-standalone-'))
    const pgMigrations = join(pgDir, 'migrations')
    mkdirSync(pgMigrations)
    const articleSetup = new URL('../../../article/src/__setup__/', import.meta.url)
    readdirSync(articleSetup)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(new URL(f, articleSetup), join(pgMigrations, `${idx + 1}-${f}`))
      })
    const pgPool = pglite.createPool({ dataDir: 'memory://' })
    try {
      await pglite.createMigrator(pgMigrations, pgPool)()
      setPool(pgPool)
      setStore(pglite.createStore(pgPool))

      const author = randomUUID()
      const created = await createArticle(author, {
        title: 'PGlite Standalone Story',
        body: 'Runs with only articles tables',
        tagList: ['postgres'],
      })
      expect(created.slug).toBe('pglite-standalone-story')

      // Rename exercises optional comments migration inside a PostgreSQL transaction via read-only catalog checks.
      const renamed = await updateArticle(created.slug, author, {
        title: 'PGlite Renamed Story',
        preserveSlug: false,
      })
      expect(renamed.status).toBe('ok')
      if (renamed.status !== 'ok') return
      expect(renamed.article.slug).toBe('pglite-renamed-story')
      expect((await getArticleBySlug(renamed.article.slug))?.id).toBe(created.id)

      // Delete exercises optional comments + reactions cleanup inside a PostgreSQL transaction via read-only catalog checks.
      expect(await deleteArticle(renamed.article.slug, author)).toEqual({
        status: 'ok',
        article: true,
      })
      expect(await getArticleBySlug(renamed.article.slug)).toBeNull()
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      await pgPool.end()
      rmSync(pgDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('rejects non-owner comment deletion on resourceType article when the articles table does not exist', async () => {
    clearResourceAccessPolicies()
    const pgPool = pglite.createPool({ dataDir: 'memory://' })
    try {
      const commentNumbersSql = readFileSync(
        new URL('../__setup__/comment_numbers.sql', import.meta.url),
        'utf8',
      )
      const commentSql = readFileSync(new URL('../__setup__/comments.sql', import.meta.url), 'utf8')
      await pgPool.query(commentSql)
      await pgPool.query(commentNumbersSql)
      setPool(pgPool)
      setStore(pglite.createStore(pgPool))

      const alice = randomUUID()
      const bob = randomUUID()
      const created = await createComment('article', 'standalone-slug', alice, {
        body: 'Alice comment without articles table',
      })

      // Non-owner must never be granted moderation when the articles table is absent.
      expect(await deleteComment(created.id, bob)).toBe(false)
      expect(await canAccessCommentResource('article', 'standalone-slug', 'moderate', bob)).toBe(
        false,
      )
      // Owner deletion still succeeds.
      expect(await deleteComment(created.id, alice)).toBe(true)
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      await pgPool.end()
    }
  }, 30_000)

  it('resolves aliases ONCE per list and count request so mid-request alias swaps cannot leak another resource (H2)', async () => {
    const idA = randomUUID()
    const idB = randomUUID()
    await createComment('article', idA, 'u1', { body: 'Public comment on A' })
    await createComment('article', idB, 'u2', { body: 'Private comment on B' })

    let resolveCalls = 0
    registerResourceAccessPolicy('article', ({ resourceId }) => resourceId === idA)
    registerResourceIdResolver('article', ({ resourceId }) => {
      if (resourceId !== 'swapping-slug') return resourceId
      resolveCalls += 1
      return resolveCalls === 1 ? idA : idB
    })

    const { call } = await start()

    // GET list resolves 'swapping-slug' exactly ONCE -> authorizes idA -> returns ONLY idA's comment.
    const listed = await call('/article/swapping-slug/comments')
    expect(listed.status).toBe(200)
    expect(resolveCalls).toBe(1)
    expect(listed.body).toMatchObject({ total: 1 })
    expect((listed.body?.data as Array<{ resourceId: string }>).map((c) => c.resourceId)).toEqual([
      idA,
    ])

    // Reset counter and verify GET count also resolves 'swapping-slug' exactly ONCE.
    resolveCalls = 0
    const counted = await call('/article/swapping-slug/comments/count')
    expect(counted.status).toBe(200)
    expect(resolveCalls).toBe(1)
    expect(counted.body).toEqual({ count: 1 })
  })

  it('supports deterministic requireAccessPolicy fail-closed mode on empty registry (M8)', async () => {
    clearResourceAccessPolicies()
    const strict = await start({ requireAccessPolicy: true })

    // Even when zero policies exist in the process, requireAccessPolicy: true fails closed (404).
    expect((await strict.call('/article/a-1/comments')).status).toBe(404)
    expect((await strict.call('/article/a-1/comments/count')).status).toBe(404)
    expect(
      (await strict.call('/article/a-1/comments', 'POST', 'u1', { body: 'Blocked' })).status,
    ).toBe(404)

    // Registering a custom policy unlocks that type while preserving fail-closed for others.
    registerResourceAccessPolicy('article', ({ resourceId }) => resourceId === 'a-1')
    expect(
      (await strict.call('/article/a-1/comments', 'POST', 'u1', { body: 'Allowed' })).status,
    ).toBe(201)
    expect((await strict.call('/article/a-1/comments')).status).toBe(200)
    expect((await strict.call('/other/x-1/comments')).status).toBe(404)
  })

  it('enforces mandatory storage/security invariants after custom schemas and validates defaultLimit (M9)', async () => {
    for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 101]) {
      expect(() => createCommentRouter({ defaultLimit: bad })).toThrow(RangeError)
    }
    expect(() => createCommentRouter({ defaultLimit: 1 })).not.toThrow()
    expect(() => createCommentRouter({ defaultLimit: 100 })).not.toThrow()

    // Permissive custom schemas must NOT bypass non-empty body, length caps, guest name caps, or UUID parentId.
    const permissive = await start({
      allowGuestComments: true,
      createSchema: z.object({
        body: z.string(),
        parentId: z.string().optional(),
        authorName: z.string().optional(),
      }),
      updateSchema: z.object({ body: z.string() }),
    })

    // Blank body create -> 400 (never 500).
    expect((await permissive.call('/post/p1/comments', 'POST', 'u1', { body: '   ' })).status).toBe(
      400,
    )

    // Oversized body create -> 400.
    expect(
      (
        await permissive.call('/post/p1/comments', 'POST', 'u1', {
          body: 'x'.repeat(COMMENT_LIMITS.bodyMax + 1),
        })
      ).status,
    ).toBe(400)

    // Oversized guest authorName -> 400.
    expect(
      (
        await permissive.call('/post/p1/comments', 'POST', undefined, {
          body: 'Valid body',
          authorName: 'g'.repeat(COMMENT_LIMITS.authorNameMax + 1),
        })
      ).status,
    ).toBe(400)

    // Malformed non-UUID parentId -> 400.
    expect(
      (
        await permissive.call('/post/p1/comments', 'POST', 'u1', {
          body: 'Valid body',
          parentId: 'not-a-uuid',
        })
      ).status,
    ).toBe(400)

    // Valid create, then permissive updateSchema still blocks blank and oversized edits with 400.
    const created = await permissive.call('/post/p1/comments', 'POST', 'u1', { body: 'Original' })
    expect(created.status).toBe(201)
    const commentId = created.body?.id as string

    expect(
      (await permissive.call(`/comments/${commentId}`, 'PUT', 'u1', { body: '   ' })).status,
    ).toBe(400)
    expect(
      (
        await permissive.call(`/comments/${commentId}`, 'PUT', 'u1', {
          body: 'x'.repeat(COMMENT_LIMITS.bodyMax + 1),
        })
      ).status,
    ).toBe(400)

    // Async custom schemas: resolving refinements work normally, while rejecting refinements
    // return structured 500 JSON with zero unhandledRejection events.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const resolvingAsync = await start({
        createSchema: createCommentSchema.refine(async (val) => val.body !== 'blocked', {
          message: 'blocked word',
        }),
        updateSchema: updateCommentSchema.refine(async (val) => val.body !== 'blocked', {
          message: 'blocked word',
        }),
      })
      expect(
        (await resolvingAsync.call('/post/p1/comments', 'POST', 'u1', { body: 'Allowed async' }))
          .status,
      ).toBe(201)
      expect(
        (await resolvingAsync.call('/post/p1/comments', 'POST', 'u1', { body: 'blocked' })).status,
      ).toBe(400)

      const rejectingAsync = await start({
        createSchema: createCommentSchema.refine(async () => {
          throw new Error('comment create async rejection')
        }),
        updateSchema: updateCommentSchema.refine(async () => {
          throw new Error('comment update async rejection')
        }),
      })
      const asyncPost = await rejectingAsync.call('/post/p1/comments', 'POST', 'u1', { body: 'Hi' })
      expect(asyncPost.status).toBe(500)
      expect(asyncPost.body).toMatchObject({ errorKey: 'comment.error.invalidSchema' })

      const asyncPut = await rejectingAsync.call(`/comments/${commentId}`, 'PUT', 'u1', {
        body: 'Hi',
      })
      expect(asyncPut.status).toBe(500)
      expect(asyncPut.body).toMatchObject({ errorKey: 'comment.error.invalidSchema' })

      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('strips spurious or invalid authorName before validation for authenticated users (L1)', async () => {
    const { call } = await start({ allowGuestComments: true })

    for (const badAuthorName of ['', '   ', 'x'.repeat(500), 12345, { nested: true }]) {
      const res = await call('/article/post-1/comments', 'POST', 'user-99', {
        body: 'Valid authenticated comment',
        authorName: badAuthorName,
      })
      expect(res.status).toBe(201)
      expect(res.body).toMatchObject({
        userId: 'user-99',
        body: 'Valid authenticated comment',
      })
      expect(res.body?.authorName ?? null).toBeNull()
    }
  })

  it('enforces cold-start article draft visibility and create blocks even with standalone article or wildcard ID resolvers (H1-R4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-resolver-draft-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comments.sql'),
        join(migDir, '3-comments.sql'),
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      const localStore = createStore(localPool)
      setPool(localPool)
      setStore(localStore)

      const draft = await createArticle('author-1', {
        title: 'Secret Resolver Draft',
        body: 'Hidden draft body',
        status: 'draft',
      })
      const pub = await createArticle('author-1', {
        title: 'Public Resolver Article',
        body: 'Visible body',
        status: 'published',
      })

      for (const resolverKey of ['article', '*'] as const) {
        clearResourceAccessPolicies()
        registerResourceIdResolver(resolverKey, ({ resourceId }) =>
          resourceId === 'alias-draft' ? draft.id : resourceId,
        )

        // Anonymous read and any create on the draft must be denied (null / 404).
        expect(await authorizeCommentResource('article', 'alias-draft', 'read', null)).toBeNull()
        expect(await authorizeCommentResource('article', draft.slug, 'read', null)).toBeNull()
        expect(await authorizeCommentResource('articles', draft.id, 'read', null)).toBeNull()
        expect(
          await authorizeCommentResource('article', 'alias-draft', 'create', 'author-1'),
        ).toBeNull()
        expect(
          await authorizeCommentResource('article', 'alias-draft', 'create', 'stranger'),
        ).toBeNull()

        // Author can read their own draft; anyone can read/comment on published articles,
        // preserving the standalone resolver's returned resourceId instead of overwriting it.
        expect(
          await authorizeCommentResource('article', 'alias-draft', 'read', 'author-1'),
        ).toEqual({ resourceType: 'article', resourceId: draft.id })
        expect(await authorizeCommentResource('article', pub.slug, 'read', null)).toEqual({
          resourceType: 'article',
          resourceId: pub.slug,
        })
        expect(await authorizeCommentResource('article', pub.slug, 'create', 'reader')).toEqual({
          resourceType: 'article',
          resourceId: pub.slug,
        })
      }
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps legitimate replies cascade-deleted during first-use moderation of a legacy thread (M6-R4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-legacy-mod-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      // Legacy schema with single-column parentId ON DELETE CASCADE FK.
      writeFileSync(
        join(migDir, '3-comments.sql'),
        `CREATE TABLE IF NOT EXISTS "comments" (
          "id" TEXT PRIMARY KEY,
          "resourceType" TEXT NOT NULL,
          "resourceId" TEXT NOT NULL,
          "userId" TEXT,
          "authorName" TEXT,
          "parentId" TEXT REFERENCES "comments"("id") ON DELETE CASCADE,
          "body" TEXT NOT NULL,
          "editedAt" TEXT,
          "createdAt" TEXT NOT NULL DEFAULT (datetime('now')),
          "updatedAt" TEXT NOT NULL DEFAULT (datetime('now'))
        );`,
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      const localStore = createStore(localPool)
      setPool(localPool)
      setStore(localStore)

      const article = await createArticle('author-1', {
        title: 'Legacy Moderation Thread',
        body: 'Body text',
      })
      const parentId = randomUUID()
      const legitimateReplyId = randomUUID()
      const unrelatedReplyId = randomUUID()

      // Seed legacy plural+slug parent and same-resource reply, plus an unrelated project reply.
      await dbCreate('comments', {
        id: parentId,
        resourceType: 'articles',
        resourceId: article.slug,
        userId: 'commenter-1',
        body: 'Legacy parent comment',
      })
      await dbCreate('comments', {
        id: legitimateReplyId,
        resourceType: 'articles',
        resourceId: article.slug,
        userId: 'commenter-2',
        parentId,
        body: 'Legitimate reply on same legacy thread',
      })
      await dbCreate('comments', {
        id: unrelatedReplyId,
        resourceType: 'project',
        resourceId: 'proj-1',
        userId: 'other-user',
        parentId,
        body: 'Cross-resource reply that must survive',
      })

      // First-use moderation deletes the legacy thread without mutating stored rows on read.
      // Legitimate same-resource reply must NOT be detached (must cascade-delete with parent),
      // while the cross-resource project reply MUST be detached and survive.
      registerArticleResourceAccess(true)
      expect(await deleteComment(parentId, 'author-1')).toBe(true)

      expect(await findById('comments', parentId)).toBeNull()
      expect(await findById('comments', legitimateReplyId)).toBeNull()
      const survivor = await findById<{ parentId: string | null }>('comments', unrelatedReplyId)
      expect(survivor).not.toBeNull()
      expect(survivor!.parentId).toBeNull()
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Boots a fresh in-memory PGlite pool and exercises concurrent read-only catalog checks across transactions.
  it(
    'handles concurrent optional reads and missing users table via read-only catalog checks in standalone PGlite transactions (M8-R4, M9-R4)',
    { timeout: 15_000 },
    async () => {
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      const profilesKey = Symbol.for('@molecule/api-resource/public-profiles')
      const holder = globalThis as Record<symbol, unknown>
      const previousProfilesLoader = holder[profilesKey]

      try {
        setPool(pgPool)
        setStore(pgStore)

        // Standalone PGlite schema: articles + comments + comment_numbers, NO users/reactions/follows.
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        // Register a real SQL users-table loader (matching @molecule/api-resource-user's getPublicProfiles)
        // when the `users` table does NOT exist in PGlite.
        holder[profilesKey] = async (ids: readonly string[]) => {
          const rows = await findMany<{ id: string }>('users', {
            where: [{ field: 'id', operator: 'in', value: [...ids] }],
            select: ['id'],
          })
          return new Map(rows.map((r) => [r.id, { id: r.id, username: null, name: null }]))
        }

        const pgAuthor = randomUUID()
        const pgCommenter = randomUUID()
        const article = await createArticle(pgAuthor, {
          title: 'Standalone PGlite Comment Post',
          body: 'Body text',
        })
        registerArticleResourceAccess(true)

        // 1. createComment runs inside a PGlite transaction and calls withAuthors after commit;
        // missing `users` table is skipped cleanly via catalog/error handling without aborting (25P02).
        const created = await createComment('article', article.slug, pgCommenter, {
          body: 'Comment created without users table in PGlite',
        })
        expect(created.resourceType).toBe('article')
        expect(created.resourceId).toBe(article.id)
        expect(created.number).toBe(1)

        // 2. Concurrent optional operations (`Promise.all`) inside ONE PGlite transaction inspect
        // catalog state without failing SQL or rolling back sibling work.
        const articleRow = await findById<ArticleRow>('articles', article.id)
        expect(articleRow).not.toBeNull()

        const [h1, h2, listed] = await withTransaction(async () => {
          const [first, second] = await Promise.all([
            hydrateArticles([articleRow!], pgAuthor),
            hydrateArticles([articleRow!], pgAuthor),
          ])
          const commentsPage = await getCommentsByResource('article', article.slug)
          return [first, second, commentsPage] as const
        })
        expect(h1[0]?.id).toBe(article.id)
        expect(h2[0]?.id).toBe(article.id)
        expect(listed.total).toBe(1)

        // 3. Concurrent absent-table read (`getFeed` with no `follows` table) alongside a sibling
        // write (`updateComment`) in ONE PGlite transaction must NEVER roll back the sibling write (H1-R5).
        const [feedPage, edited] = await withTransaction(() =>
          Promise.all([
            getFeed(pgAuthor),
            updateComment(created.id, pgCommenter, { body: 'PG Updated Body' }),
          ]),
        )
        expect(feedPage.data).toEqual([])
        expect(edited?.body).toBe('PG Updated Body')
        const persistedAfterCommit = await getCommentById(created.id)
        expect(persistedAfterCommit).not.toBeNull()
        expect(persistedAfterCommit!.body).toBe('PG Updated Body')
      } finally {
        if (previousProfilesLoader === undefined) delete holder[profilesKey]
        else holder[profilesKey] = previousProfilesLoader
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  it('does not roll back concurrent sibling writes when an optional table is absent on SQLite (H1-R5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-concurrent-write-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comments.sql'),
        join(migDir, '3-comments.sql'),
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      setPool(localPool)
      setStore(createStore(localPool))

      // Note: `follows` table does NOT exist in this database.
      const article = await createArticle('author-1', {
        title: 'Concurrent Write SQLite Post',
        body: 'Body text',
      })
      registerArticleResourceAccess(true)
      const created = await createComment('article', article.slug, 'user-1', {
        body: 'Original body',
      })

      const [feedPage, edited] = await withTransaction(() =>
        Promise.all([
          getFeed('author-1'),
          updateComment(created.id, 'user-1', { body: 'Updated body' }),
        ]),
      )
      expect(feedPage.data).toEqual([])
      expect(edited?.body).toBe('Updated body')

      const persisted = await getCommentById(created.id)
      expect(persisted).not.toBeNull()
      expect(persisted!.body).toBe('Updated body')
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Boots a fresh in-memory PGlite pool and runs trigger + rename transaction checks.
  it(
    'preserves PostgreSQL quoted identifier case so missing "Comments" trigger aborts article rename (H2-R5)',
    { timeout: 15_000 },
    async () => {
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)

        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        const pgAuthor = randomUUID()
        const pgReader = randomUUID()
        const article = await createArticle(pgAuthor, {
          title: 'Quoted Case PG Post',
          body: 'Body text',
        })
        const legacyId = randomUUID()
        await dbCreate('comments', {
          id: legacyId,
          resourceType: 'article',
          resourceId: article.slug,
          userId: pgReader,
          body: 'Legacy comment protected from quoted Comments trigger',
        })

        await pgPool.query(`
        CREATE OR REPLACE FUNCTION fail_quoted_comments_trigger() RETURNS trigger AS $$
        BEGIN
          INSERT INTO "Comments"(id) VALUES (NEW.id);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `)
        await pgPool.query(`
        CREATE TRIGGER trg_fail_quoted_comments
        AFTER UPDATE ON "comments"
        FOR EACH ROW EXECUTE FUNCTION fail_quoted_comments_trigger();
      `)

        await expect(
          updateArticle(article.slug, pgAuthor, {
            title: 'Quoted Case PG Renamed',
            preserveSlug: false,
          }),
        ).rejects.toThrow(/Comments/)

        // Old slug must remain bound to the original article and the legacy comment untouched.
        const stillOriginal = await getArticleBySlug(article.slug)
        expect(stillOriginal).not.toBeNull()
        expect(stillOriginal!.id).toBe(article.id)
        const stillLegacy = await findById<{ resourceId: string }>('comments', legacyId)
        expect(stillLegacy?.resourceId).toBe(article.slug)
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  it('allows cold-start allowedResourceTypes: [articles] across POST, list, and individual read/update/delete (M4-R5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-plural-allow-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comments.sql'),
        join(migDir, '3-comments.sql'),
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      setPool(localPool)
      setStore(createStore(localPool))

      const article = await createArticle('author-1', {
        title: 'Plural Allowlist Cold Start',
        body: 'Visible body',
      })

      // Cold start: zero registered policies or aliases, router allows plural ['articles'].
      clearResourceAccessPolicies()
      const mounted = await mountCommentRouter({ allowedResourceTypes: ['articles'] })
      try {
        const posted = await mounted.call(`/articles/${article.slug}/comments`, 'POST', 'user-1', {
          body: 'Posted under plural articles',
        })
        expect(posted.status).toBe(201)
        expect(posted.body).toBeDefined()
        const createdId = posted.body!.id as string
        expect(posted.body!.resourceType).toBe('article')
        expect(posted.body!.resourceId).toBe(article.id)

        const listed = await mounted.call(`/articles/${article.slug}/comments`)
        expect(listed.status).toBe(200)
        expect(listed.body).toBeDefined()
        expect(listed.body!.total).toBe(1)

        const single = await mounted.call(`/comments/${createdId}`)
        expect(single.status).toBe(200)
        expect(single.body).toBeDefined()
        expect(single.body!.id).toBe(createdId)

        const updated = await mounted.call(`/comments/${createdId}`, 'PUT', 'user-1', {
          body: 'Edited under plural allowlist',
        })
        expect(updated.status).toBe(200)
        expect(updated.body).toBeDefined()
        expect(updated.body!.body).toBe('Edited under plural allowlist')

        const deleted = await mounted.call(`/comments/${createdId}`, 'DELETE', 'user-1')
        expect(deleted.status).toBe(204)

        // Unrelated resource types remain rejected with 400.
        expect(
          (await mounted.call('/secret/s1/comments', 'POST', 'user-1', { body: 'Blocked' })).status,
        ).toBe(400)
      } finally {
        await mounted.close()
      }
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps deny policy active after replacing plural articles allow policy before registerArticleResourceAccess (H1-R6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-plural-replace-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comments.sql'),
        join(migDir, '3-comments.sql'),
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      setPool(localPool)
      setStore(createStore(localPool))

      const article = await createArticle('author-1', {
        title: 'Protected After Plural Replace',
        body: 'Visible article',
      })
      const pluralCommentId = randomUUID()
      const singularCommentId = randomUUID()
      await dbCreate('comments', {
        id: pluralCommentId,
        resourceType: 'articles',
        resourceId: article.id,
        userId: 'user-1',
        body: 'Protected plural comment',
      })
      await dbCreate('comments', {
        id: singularCommentId,
        resourceType: 'article',
        resourceId: article.id,
        userId: 'user-1',
        body: 'Singular comment',
      })

      // 1. Independent plural allow -> deny before registerArticleResourceAccess() leaves
      // 'articles' denied and unaliased (never shadowed or restored to allow).
      clearResourceAccessPolicies()
      registerResourceAccessPolicy('articles', () => true)
      registerResourceAccessPolicy('articles', () => false)
      registerArticleResourceAccess()

      const mounted = await mountCommentRouter()
      try {
        expect((await mounted.call(`/articles/${article.slug}/comments`)).status).toBe(404)
        expect((await mounted.call(`/articles/${article.id}/comments`)).status).toBe(404)
        expect((await mounted.call(`/comments/${pluralCommentId}`)).status).toBe(404)

        // 2. When 'articles' IS aliased to 'article', replacing 'articles' allow -> deny updates
        // BOTH 'article' and 'articles' cleanly and survives registerArticleResourceAccess().
        clearResourceAccessPolicies()
        registerResourceAccessPolicy('articles', () => true, { canonicalResourceType: 'article' })
        registerResourceAccessPolicy('articles', () => false)
        registerArticleResourceAccess()

        expect((await mounted.call(`/articles/${article.slug}/comments`)).status).toBe(404)
        expect((await mounted.call(`/article/${article.slug}/comments`)).status).toBe(404)
        expect((await mounted.call(`/article/${article.id}/comments`)).status).toBe(404)
        expect((await mounted.call(`/comments/${singularCommentId}`)).status).toBe(404)
      } finally {
        await mounted.close()
      }
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves plural articles comments in list, read, and replies when no articles table exists (M3-R6)', async () => {
    // Uses the default standalone comment-only SQLite pool (NO `articles` table).
    clearResourceAccessPolicies()
    const existingId = randomUUID()
    await dbCreate('comments', {
      id: existingId,
      resourceType: 'articles',
      resourceId: 'ext-42',
      userId: 'user-1',
      body: 'Pre-existing plural comment without articles table',
    })

    const mounted = await mountCommentRouter({ allowedResourceTypes: ['articles'] })
    try {
      const listed = await mounted.call('/articles/ext-42/comments')
      expect(listed.status).toBe(200)
      expect(listed.body).toBeDefined()
      expect(listed.body!.total).toBe(1)

      const single = await mounted.call(`/comments/${existingId}`)
      expect(single.status).toBe(200)
      expect(single.body).toBeDefined()
      expect(single.body!.resourceType).toBe('articles')

      const reply = await mounted.call('/articles/ext-42/comments', 'POST', 'user-2', {
        body: 'Reply under plural articles without articles table',
        parentId: existingId,
      })
      expect(reply.status).toBe(201)
      expect(reply.body).toBeDefined()
      expect(reply.body!.resourceType).toBe('articles')

      const repliesPage = await mounted.call(`/comments/${existingId}/replies`)
      expect(repliesPage.status).toBe(200)
      expect(repliesPage.body).toBeDefined()
      expect(repliesPage.body!.total).toBe(1)
    } finally {
      await mounted.close()
    }
  })

  it('reads legacy plural comments consistently without silent DB mutations on individual GET (L4-R6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-first-get-'))
    const savedPath = process.env.SQLITE_PATH
    let localPool: ReturnType<typeof createPool> | null = null
    try {
      const dbPath = join(dir, 'test.sqlite')
      process.env.SQLITE_PATH = dbPath

      const migDir = join(dir, 'migrations')
      mkdirSync(migDir)
      copyFileSync(
        join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
        join(migDir, '1-articles.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
        join(migDir, '2-comment_numbers.sql'),
      )
      copyFileSync(
        join(import.meta.dirname, '../__setup__/comments.sql'),
        join(migDir, '3-comments.sql'),
      )
      await createMigrator(migDir)()
      localPool = createPool({ path: dbPath })
      setPool(localPool)
      setStore(createStore(localPool))

      const article = await createArticle('author-1', {
        title: 'First Get Canonical Comment',
        body: 'Visible body',
      })
      const routerLegacyId = randomUUID()
      const portableLegacyId = randomUUID()
      await dbCreate('comments', {
        id: routerLegacyId,
        resourceType: 'articles',
        resourceId: article.slug,
        userId: 'reader-1',
        body: 'Legacy comment read via router first',
      })

      // 1. Express router GET reads the stored row cleanly without mutating the database.
      clearResourceAccessPolicies()
      const mounted = await mountCommentRouter()
      try {
        const firstGet = await mounted.call(`/comments/${routerLegacyId}`)
        expect(firstGet.status).toBe(200)
        expect(firstGet.body).toMatchObject({
          id: routerLegacyId,
          resourceType: 'articles',
          resourceId: article.slug,
        })
        const secondGet = await mounted.call(`/comments/${routerLegacyId}`)
        expect(secondGet.status).toBe(200)
        expect(secondGet.body).toMatchObject({
          id: routerLegacyId,
          resourceType: 'articles',
          resourceId: article.slug,
        })
      } finally {
        await mounted.close()
      }

      // 2. Portable read handler also returns the stored row cleanly without mutating the database.
      await dbCreate('comments', {
        id: portableLegacyId,
        resourceType: 'articles',
        resourceId: article.slug,
        userId: 'reader-2',
        body: 'Legacy comment read via portable handler first',
      })
      const resState = {
        statusCode: 200,
        body: undefined as unknown,
        locals: {},
        status(code: number) {
          resState.statusCode = code
          return resState
        },
        json(body: unknown) {
          resState.body = body
          return resState
        },
        end() {
          return resState
        },
      }
      await portableRead(
        { params: { commentId: portableLegacyId }, query: {}, body: {}, headers: {} } as never,
        resState as never,
      )
      expect(resState.statusCode).toBe(200)
      expect(resState.body).toMatchObject({
        id: portableLegacyId,
        resourceType: 'articles',
        resourceId: article.slug,
      })
    } finally {
      clearResourceAccessPolicies()
      if (localPool) await localPool.end()
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Exercises both SQLite and a fresh in-memory PGlite pool with full schema setup.
  it(
    'rejects independent singular article comments under plural-only allowlist when no articles table exists on SQLite and PGlite (H1-R7)',
    { timeout: 15_000 },
    async () => {
      // 1. SQLite without an `articles` table (uses default comment-only pool).
      clearResourceAccessPolicies()
      const sqliteSingularId = randomUUID()
      await dbCreate('comments', {
        id: sqliteSingularId,
        resourceType: 'article',
        resourceId: 'solo-1',
        userId: 'user-1',
        body: 'Independent singular comment without articles table',
      })
      const sqliteMount = await mountCommentRouter({ allowedResourceTypes: ['articles'] })
      try {
        expect((await sqliteMount.call('/article/solo-1/comments')).status).toBe(400)
        expect((await sqliteMount.call(`/comments/${sqliteSingularId}`)).status).toBe(404)
        expect((await sqliteMount.call(`/comments/${sqliteSingularId}/replies`)).status).toBe(404)
        expect(
          (
            await sqliteMount.call(`/comments/${sqliteSingularId}`, 'PUT', 'user-1', {
              body: 'Edit',
            })
          ).status,
        ).toBe(404)
        expect(
          (await sqliteMount.call(`/comments/${sqliteSingularId}`, 'DELETE', 'user-1')).status,
        ).toBe(404)
      } finally {
        await sqliteMount.close()
      }

      // 2. PGlite without an `articles` table.
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        clearResourceAccessPolicies()
        const pgUser = randomUUID()
        const pgSingularId = randomUUID()
        await dbCreate('comments', {
          id: pgSingularId,
          resourceType: 'article',
          resourceId: 'solo-pg-1',
          userId: pgUser,
          body: 'Independent PG singular comment without articles table',
        })
        const pgMount = await mountCommentRouter({ allowedResourceTypes: ['articles'] })
        try {
          expect((await pgMount.call('/article/solo-pg-1/comments')).status).toBe(400)
          expect((await pgMount.call(`/comments/${pgSingularId}`)).status).toBe(404)
          expect((await pgMount.call(`/comments/${pgSingularId}/replies`)).status).toBe(404)
          expect(
            (await pgMount.call(`/comments/${pgSingularId}`, 'PUT', pgUser, { body: 'Edit' }))
              .status,
          ).toBe(404)
          expect((await pgMount.call(`/comments/${pgSingularId}`, 'DELETE', pgUser)).status).toBe(
            404,
          )
        } finally {
          await pgMount.close()
        }
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool with full schema setup.
  it(
    'accepts the very first GET of a legacy plural comment under singular-only allowlist when articles table exists on SQLite and PGlite (M3-R7)',
    { timeout: 15_000 },
    async () => {
      // 1. SQLite with `articles` table.
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-singular-first-get-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath

        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        const article = await createArticle('author-1', {
          title: 'Singular Allowlist Legacy Read',
          body: 'Body text',
        })
        const legacyId = randomUUID()
        await dbCreate('comments', {
          id: legacyId,
          resourceType: 'articles',
          resourceId: article.slug,
          userId: 'reader-1',
          body: 'Legacy plural comment read under singular allowlist',
        })

        clearResourceAccessPolicies()
        const mounted = await mountCommentRouter({ allowedResourceTypes: ['article'] })
        try {
          const firstGet = await mounted.call(`/comments/${legacyId}`)
          expect(firstGet.status).toBe(200)
          expect(firstGet.body).toMatchObject({
            id: legacyId,
            resourceType: 'articles',
            resourceId: article.slug,
          })
        } finally {
          await mounted.close()
        }
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // 2. PGlite with `articles` table.
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        const pgAuthor = randomUUID()
        const pgReader = randomUUID()
        const article = await createArticle(pgAuthor, {
          title: 'PG Singular Allowlist Legacy Read',
          body: 'Body text',
        })
        const legacyId = randomUUID()
        await dbCreate('comments', {
          id: legacyId,
          resourceType: 'articles',
          resourceId: article.slug,
          userId: pgReader,
          body: 'PG legacy plural comment read under singular allowlist',
        })

        clearResourceAccessPolicies()
        const pgMount = await mountCommentRouter({ allowedResourceTypes: ['article'] })
        try {
          const firstGet = await pgMount.call(`/comments/${legacyId}`)
          expect(firstGet.status).toBe(200)
          expect(firstGet.body).toMatchObject({
            id: legacyId,
            resourceType: 'articles',
            resourceId: article.slug,
          })
        } finally {
          await pgMount.close()
        }
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across separate resource policies.
  it(
    'never migrates protected plural articles comments into readable singular article under separate policies on SQLite and PGlite (H1-R8)',
    { timeout: 15_000 },
    async () => {
      const runSeparatePoliciesCheck = async (
        authorId: string,
        readerId: string,
        title: string,
      ) => {
        const article = await createArticle(authorId, { title, body: 'Body text' })
        const protectedId = randomUUID()
        await dbCreate('comments', {
          id: protectedId,
          resourceType: 'articles',
          resourceId: article.slug,
          userId: readerId,
          body: 'Protected plural comment',
        })

        // Register separate policies WITHOUT aliasing 'articles' -> 'article':
        // singular 'article' is readable/writable, plural 'articles' is denied.
        clearResourceAccessPolicies()
        registerResourceAccessPolicy('article', () => true)
        registerResourceAccessPolicy('articles', () => false)

        const mounted = await mountCommentRouter()
        try {
          // Rejected POST against denied plural 'articles' must NOT migrate plural rows.
          expect(
            (
              await mounted.call(`/articles/${article.slug}/comments`, 'POST', readerId, {
                body: 'Rejected post',
              })
            ).status,
          ).toBe(404)

          // Even an allowed POST on singular 'article' must leave independent 'articles' rows alone.
          expect(
            (
              await mounted.call(`/article/${article.id}/comments`, 'POST', readerId, {
                body: 'Allowed singular post',
              })
            ).status,
          ).toBe(201)

          // Protected plural comment must stay resourceType='articles' and remain 404 to anonymous GET.
          const stored = await findById<{ resourceType: string; resourceId: string }>(
            'comments',
            protectedId,
          )
          expect(stored).toMatchObject({ resourceType: 'articles', resourceId: article.slug })
          expect((await mounted.call(`/comments/${protectedId}`)).status).toBe(404)
          expect((await mounted.call(`/articles/${article.slug}/comments`)).status).toBe(404)
        } finally {
          await mounted.close()
        }
      }

      // 1. SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-sep-policies-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runSeparatePoliciesCheck('author-1', 'reader-1', 'SQLite Separate Policies Post')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // 2. PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runSeparatePoliciesCheck(randomUUID(), randomUUID(), 'PGlite Separate Policies Post')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool with HTTP and profile-lookup error handling.
  it(
    'returns 201 with the committed comment when post-commit author profile lookup throws on SQLite and PGlite (M2-R8)',
    { timeout: 15_000 },
    async () => {
      const profilesKey = Symbol.for('@molecule/api-resource/public-profiles')
      const holder = globalThis as Record<symbol, unknown>
      const previousProfilesLoader = holder[profilesKey]
      let loaderCalls = 0

      try {
        holder[profilesKey] = async () => {
          loaderCalls += 1
          throw new Error('simulated transient profile service failure')
        }

        // 1. SQLite (create `users` table first so catalog check invokes the loader)
        clearResourceAccessPolicies()
        await pool.query('CREATE TABLE IF NOT EXISTS "users" ("id" TEXT PRIMARY KEY)')
        const sqliteMount = await mountCommentRouter()
        try {
          loaderCalls = 0
          const res = await sqliteMount.call('/post/p-profile-err/comments', 'POST', 'user-1', {
            body: 'Committed even when profile lookup throws',
          })
          expect(loaderCalls).toBe(1)
          expect(res.status).toBe(201)
          expect(res.body).toMatchObject({
            resourceType: 'post',
            resourceId: 'p-profile-err',
            body: 'Committed even when profile lookup throws',
            number: 1,
          })
          const listAfter = await sqliteMount.call('/post/p-profile-err/comments')
          expect(listAfter.status).toBe(200)
        } finally {
          await sqliteMount.close()
          await pool.query('DROP TABLE IF EXISTS "users"')
        }

        // 2. PGlite
        const pgPool = pglite.createPool({ dataDir: 'memory://' })
        const pgStore = pglite.createStore(pgPool)
        try {
          setPool(pgPool)
          setStore(pgStore)
          const commentsSql = readFileSync(
            join(import.meta.dirname, '../__setup__/comments.sql'),
            'utf8',
          )
          const commentNumbersSql = readFileSync(
            join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
            'utf8',
          )
          for (const sql of [commentsSql, commentNumbersSql]) {
            for (const stmt of sql
              .split(';')
              .map((s) => s.trim())
              .filter(Boolean)) {
              await pgPool.query(stmt)
            }
          }
          await pgPool.query('CREATE TABLE "users" ("id" TEXT PRIMARY KEY)')

          clearResourceAccessPolicies()
          const pgUser = randomUUID()
          const pgMount = await mountCommentRouter()
          try {
            loaderCalls = 0
            const res = await pgMount.call('/post/p-profile-err-pg/comments', 'POST', pgUser, {
              body: 'PG committed even when profile lookup throws',
            })
            expect(loaderCalls).toBe(1)
            expect(res.status).toBe(201)
            expect(res.body).toMatchObject({
              resourceType: 'post',
              resourceId: 'p-profile-err-pg',
              body: 'PG committed even when profile lookup throws',
              number: 1,
            })
          } finally {
            await pgMount.close()
          }
        } finally {
          await pgPool.end()
          setPool(pool)
          setStore(createStore(pool))
        }
      } finally {
        if (previousProfilesLoader === undefined) delete holder[profilesKey]
        else holder[profilesKey] = previousProfilesLoader
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across article and comment router initialization.
  it(
    'keeps unaliased plural articles protected when a shared callback branches on resourceType and when createArticleRouter initializes (H1-R9, H2-R9, H4-R9)',
    { timeout: 15_000 },
    async () => {
      const runChecks = async (authorId: string, readerId: string, prefix: string) => {
        // 1. Same callback registered on BOTH 'article' and 'articles' branching on resourceType (H1-R9).
        const art1 = await createArticle(authorId, { title: `${prefix} Shared Cb`, body: 'Body 1' })
        const pluralSlugCommentId = randomUUID()
        const pluralUuidCommentId = randomUUID()
        const singularCommentId = randomUUID()
        await dbCreate('comments', {
          id: pluralSlugCommentId,
          resourceType: 'articles',
          resourceId: art1.slug,
          userId: readerId,
          body: 'Protected plural slug comment',
        })
        await dbCreate('comments', {
          id: pluralUuidCommentId,
          resourceType: 'articles',
          resourceId: art1.id,
          userId: readerId,
          body: 'Protected plural uuid comment',
        })
        await dbCreate('comments', {
          id: singularCommentId,
          resourceType: 'article',
          resourceId: art1.id,
          userId: readerId,
          body: 'Owned singular article comment',
        })

        clearResourceAccessPolicies()
        const branchingPolicy = ({ resourceType }: { resourceType: string }) =>
          resourceType === 'article'
        registerResourceAccessPolicy('article', branchingPolicy)
        registerResourceAccessPolicy('articles', branchingPolicy)

        const mounted = await mountCommentRouter()
        try {
          expect(
            (
              await mounted.call(`/articles/${art1.slug}/comments`, 'POST', readerId, {
                body: 'Rejected plural post',
              })
            ).status,
          ).toBe(404)
          expect((await mounted.call(`/comments/${pluralSlugCommentId}`)).status).toBe(404)
          expect((await mounted.call(`/comments/${pluralUuidCommentId}`)).status).toBe(404)

          // 2. Calling createArticleRouter() (registerArticleResourceAccess()) must NOT alias
          // independent 'articles' onto 'article' or shadow its deny policy (H2-R9).
          createArticleRouter()
          expect((await mounted.call(`/comments/${pluralSlugCommentId}`)).status).toBe(404)
          expect((await mounted.call(`/comments/${pluralUuidCommentId}`)).status).toBe(404)
          expect((await mounted.call(`/articles/${art1.slug}/comments`)).status).toBe(404)
          expect((await mounted.call(`/article/${art1.id}/comments`)).status).toBe(200)
        } finally {
          await mounted.close()
        }

        // 3. deleteArticle must delete singular 'article' comments while PRESERVING independently
        // protected plural 'articles' comments matching either slug or UUID (H4-R9).
        expect(await deleteArticle(art1.slug, authorId)).toEqual({ status: 'ok', article: true })
        expect(await findById('comments', singularCommentId)).toBeNull()
        expect(await findById('comments', pluralSlugCommentId)).not.toBeNull()
        expect(await findById('comments', pluralUuidCommentId)).not.toBeNull()
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r9-plural-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runChecks('author-1', 'reader-1', 'SQLite R9')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runChecks(randomUUID(), randomUUID(), 'PGlite R9')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool with custom canonical ID resolvers.
  it(
    'never runs singular slug backfill when canonical ID resolution is disabled or customized on SQLite and PGlite (H3-R9)',
    { timeout: 15_000 },
    async () => {
      const runSlugGuardCheck = async (authorId: string, readerId: string, title: string) => {
        const article = await createArticle(authorId, { title, body: 'Body text' })
        const slugCommentId = randomUUID()
        await dbCreate('comments', {
          id: slugCommentId,
          resourceType: 'article',
          resourceId: article.slug,
          userId: readerId,
          body: 'Protected slug-keyed comment',
        })

        // Policy explicitly disables ID resolution ({ resolveResourceId: null }), denying slugs
        // while allowing UUIDs. Must stay respected even if registerArticleResourceAccess() runs.
        clearResourceAccessPolicies()
        registerResourceAccessPolicy('article', ({ resourceId }) => resourceId === article.id, {
          resolveResourceId: null,
        })
        registerArticleResourceAccess()

        const mounted = await mountCommentRouter()
        try {
          expect(
            (
              await mounted.call(`/article/${article.slug}/comments`, 'POST', readerId, {
                body: 'Rejected slug post',
              })
            ).status,
          ).toBe(404)

          // Slug comment must NOT have been rewritten to article.id and must remain 404.
          const stored = await findById<{ resourceId: string }>('comments', slugCommentId)
          expect(stored?.resourceId).toBe(article.slug)
          expect((await mounted.call(`/comments/${slugCommentId}`)).status).toBe(404)
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r9-slug-disabled-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runSlugGuardCheck('author-1', 'reader-1', 'SQLite Disabled Resolver Post')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runSlugGuardCheck(randomUUID(), randomUUID(), 'PGlite Disabled Resolver Post')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Boots a fresh in-memory PGlite pool and exercises aborted caller-managed transaction propagation.
  it(
    'propagates failing SQL profile lookups inside a caller-managed PGlite transaction instead of returning 201 on an aborted tx (M5-R9)',
    { timeout: 15_000 },
    async () => {
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      const profilesKey = Symbol.for('@molecule/api-resource/public-profiles')
      const holder = globalThis as Record<symbol, unknown>
      const previousProfilesLoader = holder[profilesKey]

      try {
        setPool(pgPool)
        setStore(pgStore)
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }
        // Create `users` table so catalog check passes, then execute broken SQL inside loader
        // to abort the caller-managed PGlite transaction (25P02).
        await pgPool.query('CREATE TABLE "users" ("id" TEXT PRIMARY KEY)')
        holder[profilesKey] = async () => {
          await pgPool.query('SELECT nonexistent_column FROM "users"')
          return new Map()
        }

        clearResourceAccessPolicies()
        const pgUser = randomUUID()
        await expect(
          withTransaction(() =>
            createComment('post', 'p-outer-tx-fail', pgUser, {
              body: 'Must throw when profile SQL aborts caller tx',
            }),
          ),
        ).rejects.toThrow(/nonexistent_column/i)

        // Transaction rolled back cleanly: zero rows committed.
        const listed = await getCommentsByResource('post', 'p-outer-tx-fail')
        expect(listed.total).toBe(0)
      } finally {
        if (previousProfilesLoader === undefined) delete holder[profilesKey]
        else holder[profilesKey] = previousProfilesLoader
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across alias, attached, and wildcard resolvers.
  it(
    'enforces explicit resolveResourceId: null across plural aliases, attached resolvers, and wildcard resolvers on SQLite and PGlite (H1-R10, H2-R10)',
    { timeout: 15_000 },
    async () => {
      const runOptOutSuite = async (authorId: string, readerId: string, prefix: string) => {
        const article = await createArticle(authorId, { title: `${prefix} Opt Out`, body: 'Body' })
        const slugCommentId = randomUUID()
        await dbCreate('comments', {
          id: slugCommentId,
          resourceType: 'article',
          resourceId: article.slug,
          userId: readerId,
          body: 'Protected slug-keyed comment',
        })

        const mounted = await mountCommentRouter()
        try {
          // 1. Explicit singular opt-out before registerArticleResourceAccess() disables UUID
          // resolution for BOTH singular 'article' AND aliased plural 'articles' (H1-R10).
          clearResourceAccessPolicies()
          registerResourceAccessPolicy('article', ({ resourceId }) => resourceId === article.id, {
            resolveResourceId: null,
          })
          registerArticleResourceAccess()

          expect(
            (
              await mounted.call(`/article/${article.slug}/comments`, 'POST', readerId, {
                body: 'Slug post on article',
              })
            ).status,
          ).toBe(404)
          expect(
            (
              await mounted.call(`/articles/${article.slug}/comments`, 'POST', readerId, {
                body: 'Slug post on articles',
              })
            ).status,
          ).toBe(404)

          // Also when alias is added manually after opt-out.
          clearResourceAccessPolicies()
          registerResourceAccessPolicy('article', ({ resourceId }) => resourceId === article.id, {
            resolveResourceId: null,
          })
          registerResourceTypeAlias('articles', 'article')
          expect(
            (
              await mounted.call(`/articles/${article.slug}/comments`, 'POST', readerId, {
                body: 'Slug post via manual alias',
              })
            ).status,
          ).toBe(404)

          // 2. Attached canonical resolver on policy function AND wildcard '*' canonical resolver
          // MUST NOT override explicit { resolveResourceId: null } (H2-R10).
          clearResourceAccessPolicies()
          const policyWithAttached = Object.assign(
            ({ resourceId }: { resourceId: string }) => resourceId === article.id,
            { resolveResourceId: resolveArticleResourceId },
          )
          registerResourceAccessPolicy('article', policyWithAttached, { resolveResourceId: null })
          registerResourceIdResolver('*', resolveArticleResourceId)
          registerResourceAccessPolicy('*', checkArticleResourceAccess)

          expect((await mounted.call(`/comments/${slugCommentId}`)).status).toBe(404)
          expect(
            (
              await mounted.call(`/article/${article.slug}/comments`, 'POST', readerId, {
                body: 'Blocked despite attached and wildcard resolvers',
              })
            ).status,
          ).toBe(404)
          expect(
            (await findById<{ resourceId: string }>('comments', slugCommentId))?.resourceId,
          ).toBe(article.slug)

          // Also when wildcard '*' policy explicitly disables resolution with an attached resolver.
          clearResourceAccessPolicies()
          registerResourceAccessPolicy('*', checkArticleResourceAccess, { resolveResourceId: null })
          expect((await mounted.call(`/comments/${slugCommentId}`)).status).toBe(200)
          expect(
            (
              await mounted.call(`/article/${article.slug}/comments`, 'POST', readerId, {
                body: 'Stored with literal slug when wildcard opts out',
              })
            ).body,
          ).toMatchObject({ resourceType: 'article', resourceId: article.slug })
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r10-optout-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runOptOutSuite('author-1', 'reader-1', 'SQLite R10')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      const pgStore = pglite.createStore(pgPool)
      try {
        setPool(pgPool)
        setStore(pgStore)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runOptOutSuite(randomUUID(), randomUUID(), 'PGlite R10')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across createArticleRouter and deleteArticle flows.
  it(
    'preserves a plural-only branching policy across createArticleRouter and deleteArticle with zero silent read/startup mutations on SQLite and PGlite (H3-R10, H4-R10)',
    { timeout: 15_000 },
    async () => {
      const runPluralBranchingSuite = async (
        authorId: string,
        readerId: string,
        prefix: string,
        baseStore: ReturnType<typeof createStore>,
      ) => {
        let silentCommentUpdates = 0
        const instrumentedStore = {
          ...baseStore,
          updateMany(
            table: string,
            where: Parameters<typeof baseStore.updateMany>[1],
            data: Parameters<typeof baseStore.updateMany>[2],
          ) {
            if (table === 'comments') silentCommentUpdates += 1
            return baseStore.updateMany(table, where, data)
          },
        }
        setStore(instrumentedStore)

        const article = await createArticle(authorId, {
          title: `${prefix} Branching`,
          body: 'Body',
        })
        const protectedPluralId = randomUUID()
        const singularId = randomUUID()
        await dbCreate('comments', {
          id: protectedPluralId,
          resourceType: 'articles',
          resourceId: article.id,
          userId: readerId,
          body: 'Protected plural-only comment',
        })
        await dbCreate('comments', {
          id: singularId,
          resourceType: 'article',
          resourceId: article.id,
          userId: readerId,
          body: 'Owned singular article comment',
        })

        // Register ONLY a plural branching policy (allows 'article', denies 'articles') BEFORE
        // default article router / handler initialization.
        clearResourceAccessPolicies()
        registerResourceAccessPolicy('articles', ({ resourceType }) => resourceType === 'article')

        createArticleRouter()
        createArticleHandlers()

        const mounted = await mountCommentRouter()
        try {
          // Plural comment MUST remain 404 (not silently aliased into 'article' and allowed).
          expect((await mounted.call(`/comments/${protectedPluralId}`)).status).toBe(404)
          expect((await mounted.call(`/articles/${article.id}/comments`)).status).toBe(404)
          // Singular article comment remains readable via default checkArticleResourceAccess.
          expect((await mounted.call(`/comments/${singularId}`)).status).toBe(200)
          await getCommentsByResource('article', article.slug)
          await getFeed(authorId)
        } finally {
          await mounted.close()
        }

        // Router startup, handler startup, list, GET, and feed executed ZERO silent comment UPDATEs.
        expect(silentCommentUpdates).toBe(0)

        // Deleting the article removes singular 'article' comments while preserving the independently
        // protected plural 'articles' comment.
        expect(await deleteArticle(article.slug, authorId)).toEqual({ status: 'ok', article: true })
        expect(await findById('comments', singularId)).toBeNull()
        expect(await findById('comments', protectedPluralId)).not.toBeNull()
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r10-plural-only-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        await runPluralBranchingSuite('author-1', 'reader-1', 'SQLite R10', createStore(localPool))
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }
        await runPluralBranchingSuite(
          randomUUID(),
          randomUUID(),
          'PGlite R10',
          pglite.createStore(pgPool),
        )
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across JS and SQL failure paths inside transactions.
  it(
    'keeps HTTP status and committed DB state aligned across profile JS and SQL failures inside caller-managed transactions on SQLite and PGlite (M7-R10)',
    { timeout: 15_000 },
    async () => {
      const profilesKey = Symbol.for('@molecule/api-resource/public-profiles')
      const holder = globalThis as Record<symbol, unknown>
      const previousProfilesLoader = holder[profilesKey]

      const makeMockRes = (userId: string) => {
        const state = {
          statusCode: 200,
          body: undefined as unknown,
          locals: { session: { userId } },
          status(code: number) {
            state.statusCode = code
            return state
          },
          json(body: unknown) {
            state.body = body
            return state
          },
          end() {
            return state
          },
        }
        return state
      }

      try {
        clearResourceAccessPolicies()
        // Create `users` table BEFORE all SQLite profile-failure cases so catalog inspection
        // actually invokes the registered profile loader inside every transaction (L4-R11).
        await pool.query('CREATE TABLE IF NOT EXISTS "users" ("id" TEXT PRIMARY KEY)')
        let loaderCalls = 0

        // 1. SQLite inside caller-managed withTransaction wrapping portableCreate and Express router:
        // (a) Ordinary JS profile exception -> SQLite tx is healthy -> 201 and 1 committed row.
        holder[profilesKey] = async () => {
          loaderCalls += 1
          throw new Error('ordinary sqlite profile js error')
        }
        const sqliteJsRes = makeMockRes('u-sqlite-js')
        await withTransaction(() =>
          portableCreate(
            {
              params: { resourceType: 'post', resourceId: 'm7-sqlite-js' },
              body: { body: 'SQLite JS profile error in caller tx' },
              query: {},
            } as never,
            sqliteJsRes as never,
          ),
        )
        expect(loaderCalls).toBe(1)
        expect(sqliteJsRes.statusCode).toBe(201)
        expect((await getCommentsByResource('post', 'm7-sqlite-js')).total).toBe(1)

        const expressSqliteApp = express()
        expressSqliteApp.use(express.json())
        expressSqliteApp.use((req, res, next) => {
          const uid = req.header('x-user-id')
          if (uid) res.locals.session = { userId: uid }
          void withTransaction(
            () =>
              new Promise<void>((resolve, reject) => {
                res.once('finish', () => resolve())
                res.once('error', reject)
                next()
              }),
          )
        })
        expressSqliteApp.use(createCommentRouter({ rateLimit: false }))
        const expressSqliteSrv = await new Promise<http.Server>((resolve) => {
          const s = expressSqliteApp.listen(0, '127.0.0.1', () => resolve(s))
        })
        try {
          loaderCalls = 0
          const port = (expressSqliteSrv.address() as { port: number }).port
          const res = await fetch(`http://127.0.0.1:${port}/post/m7-sqlite-express/comments`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-user-id': 'u-sqlite-express' },
            body: JSON.stringify({ body: 'SQLite Express JS profile error in caller tx' }),
          })
          expect(loaderCalls).toBe(1)
          expect(res.status).toBe(201)
          expect((await getCommentsByResource('post', 'm7-sqlite-express')).total).toBe(1)
        } finally {
          await new Promise<void>((resolve) => expressSqliteSrv.close(() => resolve()))
        }

        // (b) Broken SQL profile query on SQLite -> SQLite tx stays healthy -> 201 and 1 committed row.
        loaderCalls = 0
        holder[profilesKey] = async () => {
          loaderCalls += 1
          await pool.query('SELECT nonexistent_col FROM "users"')
          return new Map()
        }
        const sqliteSqlRes = makeMockRes('u-sqlite-sql')
        await withTransaction(() =>
          portableCreate(
            {
              params: { resourceType: 'post', resourceId: 'm7-sqlite-sql' },
              body: { body: 'SQLite SQL profile error in caller tx' },
              query: {},
            } as never,
            sqliteSqlRes as never,
          ),
        )
        expect(loaderCalls).toBe(1)
        expect(sqliteSqlRes.statusCode).toBe(201)
        expect((await getCommentsByResource('post', 'm7-sqlite-sql')).total).toBe(1)
        await pool.query('DROP TABLE IF EXISTS "users"')

        // 2. PGlite inside caller-managed withTransaction wrapping portableCreate:
        const pgPool = pglite.createPool({ dataDir: 'memory://' })
        try {
          setPool(pgPool)
          setStore(pglite.createStore(pgPool))
          const commentsSql = readFileSync(
            join(import.meta.dirname, '../__setup__/comments.sql'),
            'utf8',
          )
          const commentNumbersSql = readFileSync(
            join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
            'utf8',
          )
          for (const sql of [commentsSql, commentNumbersSql]) {
            for (const stmt of sql
              .split(';')
              .map((s) => s.trim())
              .filter(Boolean)) {
              await pgPool.query(stmt)
            }
          }
          await pgPool.query('CREATE TABLE "users" ("id" TEXT PRIMARY KEY)')

          // (a) Ordinary JS profile exception on PGlite -> tx is healthy -> 201 and 1 committed row.
          loaderCalls = 0
          holder[profilesKey] = async () => {
            loaderCalls += 1
            throw new Error('ordinary pg profile js error')
          }
          const pgJsRes = makeMockRes(randomUUID())
          await withTransaction(() =>
            portableCreate(
              {
                params: { resourceType: 'post', resourceId: 'm7-pg-js' },
                body: { body: 'PGlite JS profile error in caller tx' },
                query: {},
              } as never,
              pgJsRes as never,
            ),
          )
          expect(loaderCalls).toBe(1)
          expect(pgJsRes.statusCode).toBe(201)
          expect((await getCommentsByResource('post', 'm7-pg-js')).total).toBe(1)

          // (b) Broken SQL profile query on PGlite -> PG tx aborted (25P02) -> HTTP 500, tx rolls
          // back cleanly during commit, and 0 rows are committed.
          loaderCalls = 0
          holder[profilesKey] = async () => {
            loaderCalls += 1
            await pgPool.query('SELECT nonexistent_col FROM "users"')
            return new Map()
          }
          const pgSqlRes = makeMockRes(randomUUID())
          await expect(
            withTransaction(() =>
              portableCreate(
                {
                  params: { resourceType: 'post', resourceId: 'm7-pg-sql' },
                  body: { body: 'PGlite SQL profile error in caller tx' },
                  query: {},
                } as never,
                pgSqlRes as never,
              ),
            ),
          ).rejects.toThrow(/rolled back|aborted/i)
          expect(loaderCalls).toBe(1)
          expect(pgSqlRes.statusCode).toBe(500)
          expect((await getCommentsByResource('post', 'm7-pg-sql')).total).toBe(0)
        } finally {
          await pgPool.end()
          setPool(pool)
          setStore(createStore(pool))
        }
      } finally {
        await pool.query('DROP TABLE IF EXISTS "users"')
        if (previousProfilesLoader === undefined) delete holder[profilesKey]
        else holder[profilesKey] = previousProfilesLoader
        clearResourceAccessPolicies()
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across registration orders and slug migrations.
  it(
    'keeps explicit null opt-out order-independent across manual alias registration, preserves unaliased checkArticleResourceAccess plural rows, and keeps aliased slug threads readable before and after migration on SQLite and PGlite (H1-R11, H2-R11, M3-R11)',
    { timeout: 15_000 },
    async () => {
      const runRound11Checks = async (authorId: string, readerId: string, prefix: string) => {
        // 1. H1-R11: Both registration orders (opt-out on plural BEFORE adding alias AND alias
        // BEFORE opt-out) must return identical 404 through both singular and plural routes.
        const art1 = await createArticle(authorId, {
          title: `${prefix} OptOut Order`,
          body: 'Body',
        })
        const uuidOnly = ({ resourceId }: { resourceId: string }) => resourceId === art1.id

        const mounted = await mountCommentRouter()
        try {
          // Order A: alias first, then policies with null on plural, then registerArticleResourceAccess.
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', uuidOnly)
          registerResourceAccessPolicy('articles', uuidOnly, { resolveResourceId: null })
          registerArticleResourceAccess()

          expect(
            (
              await mounted.call(`/article/${art1.slug}/comments`, 'POST', readerId, {
                body: 'Order A singular',
              })
            ).status,
          ).toBe(404)
          expect(
            (
              await mounted.call(`/articles/${art1.slug}/comments`, 'POST', readerId, {
                body: 'Order A plural',
              })
            ).status,
          ).toBe(404)

          // Order B: policies with null on plural BEFORE manual alias, then registerArticleResourceAccess.
          clearResourceAccessPolicies()
          registerResourceAccessPolicy('article', uuidOnly)
          registerResourceAccessPolicy('articles', uuidOnly, { resolveResourceId: null })
          registerResourceTypeAlias('articles', 'article')
          registerArticleResourceAccess()

          expect(
            (
              await mounted.call(`/article/${art1.slug}/comments`, 'POST', readerId, {
                body: 'Order B singular',
              })
            ).status,
          ).toBe(404)
          expect(
            (
              await mounted.call(`/articles/${art1.slug}/comments`, 'POST', readerId, {
                body: 'Order B plural',
              })
            ).status,
          ).toBe(404)

          // 2. H2-R11: Unaliased checkArticleResourceAccess on 'articles' with custom resolver
          // returning null is NOT shared ownership: rename keeps protected slug comment at 404
          // and delete preserves both plural-origin rows.
          const art2 = await createArticle(authorId, {
            title: `${prefix} Independent Plural`,
            body: 'Body 2',
          })
          const pluralSlugId = randomUUID()
          const pluralUuidId = randomUUID()
          const singularOwnedId = randomUUID()
          await dbCreate('comments', {
            id: pluralSlugId,
            resourceType: 'articles',
            resourceId: art2.slug,
            userId: readerId,
            body: 'Protected plural slug comment',
          })
          await dbCreate('comments', {
            id: pluralUuidId,
            resourceType: 'articles',
            resourceId: art2.id,
            userId: readerId,
            body: 'Protected plural uuid comment',
          })
          await dbCreate('comments', {
            id: singularOwnedId,
            resourceType: 'article',
            resourceId: art2.id,
            userId: readerId,
            body: 'Singular owned comment',
          })

          clearResourceAccessPolicies()
          registerResourceAccessPolicy('articles', checkArticleResourceAccess, {
            resolveResourceId: () => null,
          })
          createArticleRouter()

          expect((await mounted.call(`/comments/${pluralSlugId}`)).status).toBe(404)
          const renamed = await updateArticle(art2.slug, authorId, {
            title: `${prefix} Independent Plural Renamed`,
            preserveSlug: false,
          })
          expect(renamed.status).toBe('ok')
          if (renamed.status !== 'ok') return

          // Protected plural slug comment must NOT have been rewritten and must stay 404.
          expect(
            await findById<{ resourceType: string; resourceId: string }>('comments', pluralSlugId),
          ).toMatchObject({ resourceType: 'articles', resourceId: art2.slug })
          expect((await mounted.call(`/comments/${pluralSlugId}`)).status).toBe(404)

          // Deleting the article removes singular 'article' comments while preserving BOTH plural rows.
          expect(await deleteArticle(renamed.article.slug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          expect(await findById('comments', singularOwnedId)).toBeNull()
          expect(await findById('comments', pluralSlugId)).not.toBeNull()
          expect(await findById('comments', pluralUuidId)).not.toBeNull()

          // 3. M3-R11: Explicit alias 'articles' -> 'article' with disabled (null) OR identity
          // resolver keeps legacy plural slug threads readable in GET, list, and count BOTH
          // before AND after migrateArticleCommentResourceIds().
          for (const mode of ['disabled', 'identity'] as const) {
            const art3 = await createArticle(authorId, {
              title: `${prefix} Aliased Slug ${mode}`,
              body: 'Body 3',
            })
            const legacyPluralSlugId = randomUUID()
            await dbCreate('comments', {
              id: legacyPluralSlugId,
              resourceType: 'articles',
              resourceId: art3.slug,
              userId: readerId,
              body: `Legacy plural slug comment (${mode})`,
            })

            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy('article', () => true, {
              resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
            })

            // Before explicit migration: GET, list, and count all agree (200 / total 1 / count 1).
            expect((await mounted.call(`/comments/${legacyPluralSlugId}`)).status).toBe(200)
            expect((await mounted.call(`/article/${art3.slug}/comments`)).body).toMatchObject({
              total: 1,
            })
            expect((await mounted.call(`/articles/${art3.slug}/comments`)).body).toMatchObject({
              total: 1,
            })
            expect((await mounted.call(`/article/${art3.slug}/comments/count`)).body).toEqual({
              count: 1,
            })
            expect((await mounted.call(`/articles/${art3.slug}/comments/count`)).body).toEqual({
              count: 1,
            })

            // Explicit migration rewrites resourceType 'articles' -> 'article' while preserving slug!
            expect(await migrateArticleCommentResourceIds()).toBeGreaterThanOrEqual(1)
            expect(
              await findById<{ resourceType: string; resourceId: string }>(
                'comments',
                legacyPluralSlugId,
              ),
            ).toMatchObject({ resourceType: 'article', resourceId: art3.slug })

            // After explicit migration: GET, list, and count still all agree (200 / total 1 / count 1).
            expect((await mounted.call(`/comments/${legacyPluralSlugId}`)).status).toBe(200)
            expect((await mounted.call(`/article/${art3.slug}/comments`)).body).toMatchObject({
              total: 1,
            })
            expect((await mounted.call(`/article/${art3.slug}/comments/count`)).body).toEqual({
              count: 1,
            })
          }
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r11-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runRound11Checks('author-1', 'reader-1', 'SQLite R11')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        setStore(pglite.createStore(pgPool))
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runRound11Checks(randomUUID(), randomUUID(), 'PGlite R11')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across 4 multi-step identity and reply scenarios.
  it(
    'fixes plural-only opt-out promotion, slug reuse under disabled/identity resolution, standalone identity threads, and replies to visible legacy parents on SQLite and PGlite (H1-R12, H2-R12, M3-R12, M4-R12)',
    { timeout: 15_000 },
    async () => {
      const runRound12Checks = async (
        authorId: string,
        otherAuthorId: string,
        readerId: string,
        prefix: string,
      ) => {
        const mounted = await mountCommentRouter()
        try {
          // 1. H1-R12: Plural-only UUID policy with `{ resolveResourceId: null }` registered BEFORE
          // `registerResourceTypeAlias('articles', 'article')` + `createArticleRouter()` must return
          // 404 on BOTH singular and plural slug POSTs, matching alias-first order.
          const art1 = await createArticle(authorId, {
            title: `${prefix} Plural OptOut`,
            body: 'B1',
          })
          const uuidOnly = ({ resourceId }: { resourceId: string }) => resourceId === art1.id

          // Order A: alias first -> plural-only policy with null -> createArticleRouter()
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('articles', uuidOnly, { resolveResourceId: null })
          createArticleRouter()
          expect(
            (
              await mounted.call(`/article/${art1.slug}/comments`, 'POST', readerId, {
                body: 'H1-R12 A singular',
              })
            ).status,
          ).toBe(404)
          expect(
            (
              await mounted.call(`/articles/${art1.slug}/comments`, 'POST', readerId, {
                body: 'H1-R12 A plural',
              })
            ).status,
          ).toBe(404)

          // Order B: plural-only policy with null BEFORE alias -> createArticleRouter()
          clearResourceAccessPolicies()
          registerResourceAccessPolicy('articles', uuidOnly, { resolveResourceId: null })
          registerResourceTypeAlias('articles', 'article')
          createArticleRouter()
          expect(
            (
              await mounted.call(`/article/${art1.slug}/comments`, 'POST', readerId, {
                body: 'H1-R12 B singular',
              })
            ).status,
          ).toBe(404)
          expect(
            (
              await mounted.call(`/articles/${art1.slug}/comments`, 'POST', readerId, {
                body: 'H1-R12 B plural',
              })
            ).status,
          ).toBe(404)

          // 2. H2-R12 + M4-R12: Under disabled (null) AND identity resolution with explicit alias:
          // - Replying to a visible legacy plural parent succeeds (201) BEFORE and AFTER migration.
          // - Renaming an article moves its slug comments (including replies) to the new slug so a
          //   new article claiming the original slug inherits 0 comments.
          // - Deleting an article removes its slug comments so a new article claiming the original
          //   slug inherits 0 comments.
          for (const mode of ['disabled', 'identity'] as const) {
            const renameTitle = `${prefix} Reuse Rename ${mode}`
            const original = await createArticle(authorId, { title: renameTitle, body: 'Original' })
            const oldSlug = original.slug
            const legacyParentId = randomUUID()
            await dbCreate('comments', {
              id: legacyParentId,
              resourceType: 'articles',
              resourceId: oldSlug,
              userId: readerId,
              body: `Legacy parent (${mode})`,
            })

            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy('article', () => true, {
              resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
            })

            // M4-R12: Replying to visible legacy plural parent BEFORE migration returns 201 and
            // appears in getReplies + count.
            const replyBefore = await mounted.call(
              `/article/${oldSlug}/comments`,
              'POST',
              readerId,
              {
                body: `Reply before migration (${mode})`,
                parentId: legacyParentId,
              },
            )
            expect(replyBefore.status).toBe(201)
            expect((await mounted.call(`/comments/${legacyParentId}/replies`)).body).toMatchObject({
              total: 1,
            })
            expect((await mounted.call(`/article/${oldSlug}/comments/count`)).body).toEqual({
              count: 2,
            })

            // Explicit migration preserves slug while converting 'articles' -> 'article' across
            // parent and reply via ON UPDATE CASCADE; replying AFTER migration also returns 201.
            expect(await migrateArticleCommentResourceIds()).toBeGreaterThanOrEqual(1)
            const replyAfter = await mounted.call(
              `/article/${oldSlug}/comments`,
              'POST',
              readerId,
              {
                body: `Reply after migration (${mode})`,
                parentId: legacyParentId,
              },
            )
            expect(replyAfter.status).toBe(201)
            expect((await mounted.call(`/article/${oldSlug}/comments/count`)).body).toEqual({
              count: 3,
            })

            // H2-R12 (Rename + Slug Reuse): rename original -> new slug; new article claims oldSlug.
            const renamed = await updateArticle(oldSlug, authorId, {
              title: `${prefix} Moved Away ${mode}`,
              preserveSlug: false,
            })
            expect(renamed.status).toBe('ok')
            if (renamed.status !== 'ok') return
            const newSlug = renamed.article.slug
            expect(newSlug).not.toBe(oldSlug)

            const reuserAfterRename = await createArticle(otherAuthorId, {
              title: renameTitle,
              body: 'New article claiming old slug',
            })
            expect(reuserAfterRename.slug).toBe(oldSlug)

            // Reused slug has 0 comments; renamed article retains all 3 comments (1 parent + 2 replies).
            expect((await mounted.call(`/article/${oldSlug}/comments`)).body).toMatchObject({
              total: 0,
            })
            expect((await mounted.call(`/article/${oldSlug}/comments/count`)).body).toEqual({
              count: 0,
            })
            expect((await mounted.call(`/article/${newSlug}/comments`)).body).toMatchObject({
              total: 1,
            })
            expect((await mounted.call(`/article/${newSlug}/comments/count`)).body).toEqual({
              count: 3,
            })

            // H2-R12 (Delete + Slug Reuse): delete renamed article -> new article claims newSlug.
            expect(await deleteArticle(newSlug, authorId)).toEqual({ status: 'ok', article: true })
            const reuserAfterDelete = await createArticle(otherAuthorId, {
              title: `${prefix} Moved Away ${mode}`,
              body: 'New article claiming deleted slug',
            })
            expect(reuserAfterDelete.slug).toBe(newSlug)
            expect((await mounted.call(`/article/${newSlug}/comments`)).body).toMatchObject({
              total: 0,
            })
            expect((await mounted.call(`/article/${newSlug}/comments/count`)).body).toEqual({
              count: 0,
            })
          }

          // 3. M3-R12: Explicit alias + standalone identity resolver with NO registered policy keeps
          // GET, list, count, and replies consistent BEFORE and AFTER migration (while still
          // protecting drafts).
          const pubArt = await createArticle(authorId, {
            title: `${prefix} Standalone Identity Pub`,
            body: 'Public body',
          })
          const draftArt = await createArticle(authorId, {
            title: `${prefix} Standalone Identity Draft`,
            body: 'Secret draft',
            status: 'draft',
          })
          const standaloneLegacyId = randomUUID()
          await dbCreate('comments', {
            id: standaloneLegacyId,
            resourceType: 'articles',
            resourceId: pubArt.slug,
            userId: readerId,
            body: 'Standalone identity legacy comment',
          })
          await dbCreate('comments', {
            id: randomUUID(),
            resourceType: 'article',
            resourceId: draftArt.slug,
            userId: authorId,
            body: 'Draft comment stays private',
          })

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceIdResolver('article', ({ resourceId }) => resourceId)

          // Draft still stays hidden from anonymous readers.
          expect((await mounted.call(`/article/${draftArt.slug}/comments`)).status).toBe(404)

          // Before migration: GET, list, count, and replies all work consistently!
          expect((await mounted.call(`/comments/${standaloneLegacyId}`)).status).toBe(200)
          expect((await mounted.call(`/article/${pubArt.slug}/comments`)).body).toMatchObject({
            total: 1,
          })
          expect((await mounted.call(`/article/${pubArt.slug}/comments/count`)).body).toEqual({
            count: 1,
          })
          const standaloneReply = await mounted.call(
            `/article/${pubArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Reply under standalone identity resolver', parentId: standaloneLegacyId },
          )
          expect(standaloneReply.status).toBe(201)

          // After migration: row stays keyed by slug (resourceType becomes 'article'); list/count/GET agree!
          expect(await migrateArticleCommentResourceIds()).toBeGreaterThanOrEqual(1)
          expect(
            await findById<{ resourceType: string; resourceId: string }>(
              'comments',
              standaloneLegacyId,
            ),
          ).toMatchObject({ resourceType: 'article', resourceId: pubArt.slug })
          expect((await mounted.call(`/comments/${standaloneLegacyId}`)).status).toBe(200)
          expect((await mounted.call(`/article/${pubArt.slug}/comments`)).body).toMatchObject({
            total: 1,
          })
          expect((await mounted.call(`/article/${pubArt.slug}/comments/count`)).body).toEqual({
            count: 2,
          })
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r12-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runRound12Checks('author-1', 'author-2', 'reader-1', 'SQLite R12')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        setStore(pglite.createStore(pgPool))
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runRound12Checks(randomUUID(), randomUUID(), randomUUID(), 'PGlite R12')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across concurrent rename serialization and alias chains.
  it(
    'serializes concurrent renames, handles chained aliases, preserves standalone plural identity resolvers, and reports cascaded row counts on SQLite and PGlite (H1-R13, H2-R13, M3-R13, L4-R13)',
    { timeout: 15_000 },
    async () => {
      const runRound13Checks = async (
        authorId: string,
        otherAuthorId: string,
        readerId: string,
        prefix: string,
      ) => {
        const mounted = await mountCommentRouter()
        try {
          // 1. H1-R13: Concurrent renames targeting the same original slug must serialize atomically
          // so only one succeeds and reusing any intermediate/original slug inherits 0 comments.
          for (const mode of ['disabled', 'identity'] as const) {
            for (let attempt = 1; attempt <= 3; attempt++) {
              const origTitle = `${prefix} Race ${mode} ${attempt}`
              const titleB = `${prefix} RaceB ${mode} ${attempt}`
              const titleC = `${prefix} RaceC ${mode} ${attempt}`
              const original = await createArticle(authorId, { title: origTitle, body: 'Body' })
              const origSlug = original.slug

              clearResourceAccessPolicies()
              registerResourceTypeAlias('articles', 'article')
              registerResourceAccessPolicy('article', () => true, {
                resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
              })

              const parentRes = await mounted.call(
                `/article/${origSlug}/comments`,
                'POST',
                readerId,
                { body: `Race parent ${attempt}` },
              )
              expect(parentRes.status).toBe(201)
              const parentId = parentRes.body!.id as string
              const replyRes = await mounted.call(
                `/article/${origSlug}/comments`,
                'POST',
                readerId,
                {
                  body: `Race reply ${attempt}`,
                  parentId,
                },
              )
              expect(replyRes.status).toBe(201)

              const [r1, r2] = await Promise.all([
                updateArticle(origSlug, authorId, { title: titleB, preserveSlug: false }),
                updateArticle(origSlug, authorId, { title: titleC, preserveSlug: false }),
              ])
              const successes = [r1, r2].filter((r) => r.status === 'ok')
              const misses = [r1, r2].filter((r) => r.status === 'not_found')
              expect(successes).toHaveLength(1)
              expect(misses).toHaveLength(1)

              const winnerSlug = successes[0]!.status === 'ok' ? successes[0]!.article.slug : ''
              const loserTitle = winnerSlug.includes('raceb') ? titleC : titleB

              // Reusing the original slug OR the losing title's slug must inherit 0 comments;
              // the winning renamed article keeps BOTH parent and reply.
              const reuserOrig = await createArticle(otherAuthorId, {
                title: origTitle,
                body: 'Claims original slug',
              })
              expect(reuserOrig.slug).toBe(origSlug)
              const reuserOther = await createArticle(otherAuthorId, {
                title: loserTitle,
                body: 'Claims other slug',
              })

              expect((await mounted.call(`/article/${origSlug}/comments/count`)).body).toEqual({
                count: 0,
              })
              expect(
                (await mounted.call(`/article/${reuserOther.slug}/comments/count`)).body,
              ).toEqual({ count: 0 })
              expect((await mounted.call(`/article/${winnerSlug}/comments/count`)).body).toEqual({
                count: 2,
              })
            }
          }

          // 2. H2-R13 + L4-R13: Chained alias (`articles -> entry -> article`) migrates, renames,
          // and deletes cleanly, AND migrateArticleCommentResourceIds reports full cascaded count
          // (parent + reply + nested reply = 3, then 0 on repeat).
          const chainTitle = `${prefix} Chained Alias Post`
          const chainArt = await createArticle(authorId, { title: chainTitle, body: 'Chain body' })
          const chainOldSlug = chainArt.slug

          clearResourceAccessPolicies()
          registerResourceTypeAlias('entry', 'article')
          registerResourceTypeAlias('articles', 'entry')
          registerResourceAccessPolicy('article', () => true, { resolveResourceId: null })

          // Seed legacy plural parent + reply + nested reply under 'articles' + slug.
          const chainParentId = randomUUID()
          await dbCreate('comments', {
            id: chainParentId,
            resourceType: 'articles',
            resourceId: chainOldSlug,
            userId: readerId,
            body: 'Chained parent',
          })
          const chainReply = await mounted.call(
            `/article/${chainOldSlug}/comments`,
            'POST',
            readerId,
            { body: 'Chained reply', parentId: chainParentId },
          )
          expect(chainReply.status).toBe(201)
          const chainNested = await mounted.call(
            `/article/${chainOldSlug}/comments`,
            'POST',
            readerId,
            { body: 'Chained nested reply', parentId: chainReply.body!.id as string },
          )
          expect(chainNested.status).toBe(201)

          // L4-R13: Migration accurately reports all 3 migrated rows (including 2 cascaded replies),
          // and a second call reports 0.
          expect(await migrateArticleCommentResourceIds()).toBe(3)
          expect(await migrateArticleCommentResourceIds()).toBe(0)

          // Also verify pre-migration chained rename moves an unmigrated 'entry' + 'articles' thread.
          const chainRenameTitle = `${prefix} Chained Rename Unmigrated`
          const chainArt2 = await createArticle(authorId, {
            title: chainRenameTitle,
            body: 'Chain body 2',
          })
          const chainArt2OldSlug = chainArt2.slug
          const unmigratedParentId = randomUUID()
          await dbCreate('comments', {
            id: unmigratedParentId,
            resourceType: 'articles',
            resourceId: chainArt2OldSlug,
            userId: readerId,
            body: 'Unmigrated chained parent',
          })
          const unmigratedReply = await mounted.call(
            `/article/${chainArt2OldSlug}/comments`,
            'POST',
            readerId,
            { body: 'Unmigrated chained reply', parentId: unmigratedParentId },
          )
          expect(unmigratedReply.status).toBe(201)

          const renamedChain = await updateArticle(chainArt2OldSlug, authorId, {
            title: `${prefix} Chained Renamed Target`,
            preserveSlug: false,
          })
          expect(renamedChain.status).toBe('ok')
          if (renamedChain.status !== 'ok') return
          const chainNewSlug = renamedChain.article.slug

          const chainReuser = await createArticle(otherAuthorId, {
            title: chainRenameTitle,
            body: 'Replacement claiming old chained slug',
          })
          expect(chainReuser.slug).toBe(chainArt2OldSlug)
          expect((await mounted.call(`/article/${chainArt2OldSlug}/comments/count`)).body).toEqual({
            count: 0,
          })
          expect((await mounted.call(`/article/${chainNewSlug}/comments/count`)).body).toEqual({
            count: 2,
          })

          expect(await deleteArticle(chainNewSlug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          const chainReuserAfterDel = await createArticle(otherAuthorId, {
            title: `${prefix} Chained Renamed Target`,
            body: 'Replacement after delete',
          })
          expect(chainReuserAfterDel.slug).toBe(chainNewSlug)
          expect((await mounted.call(`/article/${chainNewSlug}/comments/count`)).body).toEqual({
            count: 0,
          })

          // 3. M3-R13: Standalone plural identity resolver WITHOUT an explicit alias keeps GET (200),
          // list (total 1), count (1 -> 2), and replies (201) intact BEFORE and AFTER migration.
          const pluralStandaloneArt = await createArticle(authorId, {
            title: `${prefix} Standalone Plural Identity`,
            body: 'Body',
          })
          clearResourceAccessPolicies()
          registerResourceIdResolver('articles', ({ resourceId }) => resourceId)

          const postedPlural = await mounted.call(
            `/articles/${pluralStandaloneArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Posted under standalone plural identity resolver' },
          )
          expect(postedPlural.status).toBe(201)
          const pluralRootId = postedPlural.body!.id as string

          await migrateArticleCommentResourceIds()
          expect(
            await findById<{ resourceType: string; resourceId: string }>('comments', pluralRootId),
          ).toMatchObject({ resourceType: 'articles', resourceId: pluralStandaloneArt.slug })
          expect(await migrateArticleCommentResourceIds()).toBe(0)

          expect((await mounted.call(`/comments/${pluralRootId}`)).status).toBe(200)
          expect(
            (await mounted.call(`/articles/${pluralStandaloneArt.slug}/comments`)).body,
          ).toMatchObject({ total: 1 })
          expect(
            (await mounted.call(`/articles/${pluralStandaloneArt.slug}/comments/count`)).body,
          ).toEqual({ count: 1 })
          const pluralReply = await mounted.call(
            `/articles/${pluralStandaloneArt.slug}/comments`,
            'POST',
            readerId,
            {
              body: 'Reply after migration under standalone plural resolver',
              parentId: pluralRootId,
            },
          )
          expect(pluralReply.status).toBe(201)
          expect(
            (await mounted.call(`/articles/${pluralStandaloneArt.slug}/comments/count`)).body,
          ).toEqual({ count: 2 })

          // Rename and delete under standalone plural identity resolver also prevent slug reuse leaks
          // while keeping comments accessible under 'articles'.
          const renamedPlural = await updateArticle(pluralStandaloneArt.slug, authorId, {
            title: `${prefix} Standalone Plural Moved`,
            preserveSlug: false,
          })
          expect(renamedPlural.status).toBe('ok')
          if (renamedPlural.status !== 'ok') return
          const pluralReuser = await createArticle(otherAuthorId, {
            title: `${prefix} Standalone Plural Identity`,
            body: 'Claims old standalone plural slug',
          })
          expect(pluralReuser.slug).toBe(pluralStandaloneArt.slug)
          expect(
            (await mounted.call(`/articles/${pluralReuser.slug}/comments/count`)).body,
          ).toEqual({
            count: 0,
          })
          expect(
            (await mounted.call(`/articles/${renamedPlural.article.slug}/comments/count`)).body,
          ).toEqual({ count: 2 })
          expect(await deleteArticle(renamedPlural.article.slug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          const pluralReuserAfterDel = await createArticle(otherAuthorId, {
            title: `${prefix} Standalone Plural Moved`,
            body: 'Claims deleted standalone plural slug',
          })
          expect(
            (await mounted.call(`/articles/${pluralReuserAfterDel.slug}/comments/count`)).body,
          ).toEqual({ count: 0 })
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r13-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runRound13Checks('author-1', 'author-2', 'reader-1', 'SQLite R13')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        setStore(pglite.createStore(pgPool))
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runRound13Checks(randomUUID(), randomUUID(), randomUUID(), 'PGlite R13')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across shared-transaction concurrent renames.
  it(
    'serializes concurrent renames inside a shared transaction, cleans chained aliases ending in standalone plural articles, and preserves standalone wildcard resolveArticleResourceId plural threads on SQLite and PGlite (H1-R14, H2-R14, M3-R14)',
    { timeout: 15_000 },
    async () => {
      const runRound14Checks = async (
        authorId: string,
        otherAuthorId: string,
        readerId: string,
        prefix: string,
      ) => {
        const mounted = await mountCommentRouter()
        try {
          // 1. H1-R14: Concurrent renames inside ONE shared withTransaction() serialize via
          // the per-transaction mutation queue so only one succeeds and slug reuse inherits 0 comments.
          for (const mode of ['disabled', 'identity'] as const) {
            for (let attempt = 1; attempt <= 3; attempt++) {
              const origTitle = `${prefix} SharedTx ${mode} ${attempt}`
              const titleB = `${prefix} SharedTxB ${mode} ${attempt}`
              const titleC = `${prefix} SharedTxC ${mode} ${attempt}`
              const original = await createArticle(authorId, { title: origTitle, body: 'Body' })
              const origSlug = original.slug

              clearResourceAccessPolicies()
              registerResourceTypeAlias('articles', 'article')
              registerResourceAccessPolicy('article', () => true, {
                resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
              })

              const parentRes = await mounted.call(
                `/article/${origSlug}/comments`,
                'POST',
                readerId,
                { body: `SharedTx parent ${attempt}` },
              )
              expect(parentRes.status).toBe(201)
              const replyRes = await mounted.call(
                `/article/${origSlug}/comments`,
                'POST',
                readerId,
                {
                  body: `SharedTx reply ${attempt}`,
                  parentId: parentRes.body!.id as string,
                },
              )
              expect(replyRes.status).toBe(201)

              const [r1, r2] = await withTransaction(() =>
                Promise.all([
                  updateArticle(origSlug, authorId, { title: titleB, preserveSlug: false }),
                  updateArticle(origSlug, authorId, { title: titleC, preserveSlug: false }),
                ]),
              )
              const successes = [r1, r2].filter((r) => r.status === 'ok')
              const misses = [r1, r2].filter((r) => r.status === 'not_found')
              expect(successes).toHaveLength(1)
              expect(misses).toHaveLength(1)

              const winnerSlug = successes[0]!.status === 'ok' ? successes[0]!.article.slug : ''
              const loserTitle = winnerSlug.includes('sharedtxb') ? titleC : titleB

              const reuserOrig = await createArticle(otherAuthorId, {
                title: origTitle,
                body: 'Claims orig slug after shared tx race',
              })
              expect(reuserOrig.slug).toBe(origSlug)
              const reuserLoser = await createArticle(otherAuthorId, {
                title: loserTitle,
                body: 'Claims loser slug after shared tx race',
              })

              expect((await mounted.call(`/article/${origSlug}/comments/count`)).body).toEqual({
                count: 0,
              })
              expect(
                (await mounted.call(`/article/${reuserLoser.slug}/comments/count`)).body,
              ).toEqual({ count: 0 })
              expect((await mounted.call(`/article/${winnerSlug}/comments/count`)).body).toEqual({
                count: 2,
              })
            }
          }

          // 2. H2-R14: Chained aliases ending in standalone plural `articles`
          // (`entries -> entry -> articles`) with identity resolution clean up parent and reply
          // across BOTH rename and delete so replacement articles inherit 0 comments.
          const chainPluralTitle = `${prefix} Chain Plural Identity`
          const chainPluralArt = await createArticle(authorId, {
            title: chainPluralTitle,
            body: 'Chain plural body',
          })
          const chainPluralOldSlug = chainPluralArt.slug

          clearResourceAccessPolicies()
          registerResourceTypeAlias('entry', 'articles')
          registerResourceTypeAlias('entries', 'entry')
          registerResourceIdResolver('articles', ({ resourceId }) => resourceId)

          const legacyEntriesParentId = randomUUID()
          await dbCreate('comments', {
            id: legacyEntriesParentId,
            resourceType: 'entries',
            resourceId: chainPluralOldSlug,
            userId: readerId,
            body: 'Legacy entries parent',
          })
          const entriesReply = await mounted.call(
            `/articles/${chainPluralOldSlug}/comments`,
            'POST',
            readerId,
            { body: 'Reply on entries parent', parentId: legacyEntriesParentId },
          )
          expect(entriesReply.status).toBe(201)

          const renamedPluralChain = await updateArticle(chainPluralOldSlug, authorId, {
            title: `${prefix} Chain Plural Moved`,
            preserveSlug: false,
          })
          expect(renamedPluralChain.status).toBe('ok')
          if (renamedPluralChain.status !== 'ok') return
          const chainPluralNewSlug = renamedPluralChain.article.slug

          const reuserPluralChain = await createArticle(otherAuthorId, {
            title: chainPluralTitle,
            body: 'Replacement claiming old standalone plural chain slug',
          })
          expect(reuserPluralChain.slug).toBe(chainPluralOldSlug)
          expect(
            (await mounted.call(`/articles/${chainPluralOldSlug}/comments/count`)).body,
          ).toEqual({ count: 0 })
          expect(
            (await mounted.call(`/articles/${chainPluralNewSlug}/comments/count`)).body,
          ).toEqual({ count: 2 })

          expect(await deleteArticle(chainPluralNewSlug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          const reuserPluralChainAfterDel = await createArticle(otherAuthorId, {
            title: `${prefix} Chain Plural Moved`,
            body: 'Replacement after standalone plural chain delete',
          })
          expect(reuserPluralChainAfterDel.slug).toBe(chainPluralNewSlug)
          expect(
            (await mounted.call(`/articles/${chainPluralNewSlug}/comments/count`)).body,
          ).toEqual({ count: 0 })

          // 3. M3-R14: Standalone wildcard `resolveArticleResourceId` resolver (zero policies,
          // no explicit alias) keeps plural threads intact after `migrateArticleCommentResourceIds()`:
          // GET 200, list 1, count 1 -> 2, and replies 201.
          const wildcardArt = await createArticle(authorId, {
            title: `${prefix} Wildcard Canonical Plural`,
            body: 'Wildcard body',
          })
          clearResourceAccessPolicies()
          registerResourceIdResolver('*', resolveArticleResourceId)

          const wildcardPost = await mounted.call(
            `/articles/${wildcardArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Posted under standalone wildcard resolveArticleResourceId' },
          )
          expect(wildcardPost.status).toBe(201)
          const wildcardRootId = wildcardPost.body!.id as string

          await migrateArticleCommentResourceIds()
          expect(
            await findById<{ resourceType: string; resourceId: string }>(
              'comments',
              wildcardRootId,
            ),
          ).toMatchObject({ resourceType: 'articles', resourceId: wildcardArt.id })

          expect((await mounted.call(`/comments/${wildcardRootId}`)).status).toBe(200)
          expect((await mounted.call(`/articles/${wildcardArt.slug}/comments`)).body).toMatchObject(
            {
              total: 1,
            },
          )
          expect((await mounted.call(`/articles/${wildcardArt.slug}/comments/count`)).body).toEqual(
            {
              count: 1,
            },
          )
          const wildcardReply = await mounted.call(
            `/articles/${wildcardArt.slug}/comments`,
            'POST',
            readerId,
            {
              body: 'Reply after migration under wildcard canonical resolver',
              parentId: wildcardRootId,
            },
          )
          expect(wildcardReply.status).toBe(201)
          expect((await mounted.call(`/articles/${wildcardArt.slug}/comments/count`)).body).toEqual(
            {
              count: 2,
            },
          )
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r14-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runRound14Checks('author-1', 'author-2', 'reader-1', 'SQLite R14')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        setStore(pglite.createStore(pgPool))
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runRound14Checks(randomUUID(), randomUUID(), randomUUID(), 'PGlite R14')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
  )

  // Exercises both SQLite and a fresh in-memory PGlite pool across concurrent createComment + rename/delete transactions (~9s on CI runners).
  it(
    'serializes concurrent createComment with rename/delete inside a shared transaction and migrates standalone wildcard plural slug threads when switching to resolveArticleResourceId on SQLite and PGlite (H1-R15, M2-R15)',
    { timeout: 45_000 },
    async () => {
      const runRound15Checks = async (
        authorId: string,
        otherAuthorId: string,
        readerId: string,
        prefix: string,
      ) => {
        const mounted = await mountCommentRouter()
        try {
          // 1. M2-R15: Switching a standalone wildcard resolver from identity to
          // `resolveArticleResourceId` upgrades legacy plural slug threads (parent + reply) in place
          // via `migrateArticleCommentResourceIds()` while keeping `resourceType: 'articles'`.
          const switchArt = await createArticle(authorId, {
            title: `${prefix} Switch Wildcard Resolver`,
            body: 'Body',
          })
          clearResourceAccessPolicies()
          registerResourceIdResolver('*', ({ resourceId }) => resourceId)

          const slugParent = await mounted.call(
            `/articles/${switchArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Wildcard identity parent' },
          )
          expect(slugParent.status).toBe(201)
          const slugParentId = slugParent.body!.id as string
          const slugReply = await mounted.call(
            `/articles/${switchArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Wildcard identity reply', parentId: slugParentId },
          )
          expect(slugReply.status).toBe(201)

          // Switch standalone wildcard resolver to canonical `resolveArticleResourceId`.
          registerResourceIdResolver('*', resolveArticleResourceId)

          // Explicit migration upgrades both parent and reply to ('articles', switchArt.id).
          expect(await migrateArticleCommentResourceIds()).toBe(2)
          expect(await migrateArticleCommentResourceIds()).toBe(0)
          expect(
            await findById<{ resourceType: string; resourceId: string }>('comments', slugParentId),
          ).toMatchObject({ resourceType: 'articles', resourceId: switchArt.id })

          expect((await mounted.call(`/comments/${slugParentId}`)).status).toBe(200)
          expect((await mounted.call(`/articles/${switchArt.slug}/comments`)).body).toMatchObject({
            total: 1,
          })
          expect((await mounted.call(`/articles/${switchArt.slug}/comments/count`)).body).toEqual({
            count: 2,
          })
          const postSwitchReply = await mounted.call(
            `/articles/${switchArt.slug}/comments`,
            'POST',
            readerId,
            { body: 'Reply after switching wildcard resolver', parentId: slugParentId },
          )
          expect(postSwitchReply.status).toBe(201)
          expect((await mounted.call(`/articles/${switchArt.slug}/comments/count`)).body).toEqual({
            count: 3,
          })

          // 2. H1-R15 + L1-R16: Concurrent comment creation + article rename/delete inside ONE shared
          // withTransaction() must serialize through the shared tx mutation queue in BOTH orderings:
          // - Queued first: createComment succeeds and rename rekeys (or delete removes) it cleanly.
          // - Queued second: createComment fails explicitly with CommentResourceAccessError.
          for (const mode of ['disabled', 'identity'] as const) {
            for (let attempt = 1; attempt <= 3; attempt++) {
              // (a1) createComment queued FIRST before updateArticle (rename).
              const renameTitle = `${prefix} CmtRename ${mode} ${attempt}`
              const movedTitle = `${prefix} CmtMoved ${mode} ${attempt}`
              const artRename = await createArticle(authorId, { title: renameTitle, body: 'Body' })
              const oldSlug = artRename.slug

              clearResourceAccessPolicies()
              registerResourceTypeAlias('articles', 'article')
              registerResourceAccessPolicy('article', checkArticleResourceAccess, {
                resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
              })

              const [createdFirst, renameOutcome] = await withTransaction(() =>
                Promise.all([
                  createComment('article', oldSlug, readerId, {
                    body: `Concurrent comment during rename ${attempt}`,
                  }),
                  updateArticle(oldSlug, authorId, { title: movedTitle, preserveSlug: false }),
                ]),
              )
              expect(createdFirst.id).toBeTruthy()
              expect(createdFirst.number).toBeGreaterThan(0)
              expect(renameOutcome.status).toBe('ok')
              if (renameOutcome.status !== 'ok') return
              const newSlug = renameOutcome.article.slug

              const reuserRename = await createArticle(otherAuthorId, {
                title: renameTitle,
                body: 'Replacement claiming renamed slug',
              })
              expect(reuserRename.slug).toBe(oldSlug)
              expect((await mounted.call(`/article/${oldSlug}/comments/count`)).body).toEqual({
                count: 0,
              })
              expect((await mounted.call(`/article/${newSlug}/comments/count`)).body).toEqual({
                count: 1,
              })

              // (a2) updateArticle (rename) queued FIRST before createComment -> explicit denial.
              const renameSecondTitle = `${prefix} RenameFirst ${mode} ${attempt}`
              const movedSecondTitle = `${prefix} RenameFirstMoved ${mode} ${attempt}`
              const artRename2 = await createArticle(authorId, {
                title: renameSecondTitle,
                body: 'Body',
              })
              const oldSlug2 = artRename2.slug
              let renameSecondErr: unknown
              const [renameFirstOutcome] = await withTransaction(() =>
                Promise.all([
                  updateArticle(oldSlug2, authorId, {
                    title: movedSecondTitle,
                    preserveSlug: false,
                  }),
                  createComment('article', oldSlug2, readerId, {
                    body: `Denied comment after rename ${attempt}`,
                  }).catch((err: unknown) => {
                    renameSecondErr = err
                    return null
                  }),
                ]),
              )
              expect(renameFirstOutcome.status).toBe('ok')
              expect(renameSecondErr).toBeInstanceOf(CommentResourceAccessError)
              const reuserRename2 = await createArticle(otherAuthorId, {
                title: renameSecondTitle,
                body: 'Replacement after rename-first race',
              })
              expect(reuserRename2.slug).toBe(oldSlug2)
              expect((await mounted.call(`/article/${oldSlug2}/comments/count`)).body).toEqual({
                count: 0,
              })

              // (b1) createComment queued FIRST before deleteArticle -> created then deleted cleanly.
              const delTitle = `${prefix} CmtDelete ${mode} ${attempt}`
              const artDel = await createArticle(authorId, { title: delTitle, body: 'Body' })
              const delSlug = artDel.slug

              const [createdBeforeDel, delOutcome] = await withTransaction(() =>
                Promise.all([
                  createComment('article', delSlug, readerId, {
                    body: `Concurrent comment during delete ${attempt}`,
                  }),
                  deleteArticle(delSlug, authorId),
                ]),
              )
              expect(createdBeforeDel.id).toBeTruthy()
              expect(createdBeforeDel.number).toBeGreaterThan(0)
              expect(delOutcome).toEqual({ status: 'ok', article: true })
              expect(await findById('comments', createdBeforeDel.id)).toBeNull()

              const reuserDel = await createArticle(otherAuthorId, {
                title: delTitle,
                body: 'Replacement claiming deleted slug',
              })
              expect(reuserDel.slug).toBe(delSlug)
              expect((await mounted.call(`/article/${delSlug}/comments/count`)).body).toEqual({
                count: 0,
              })

              // (b2) deleteArticle queued FIRST before createComment -> explicit denial.
              const delSecondTitle = `${prefix} DeleteFirst ${mode} ${attempt}`
              const artDel2 = await createArticle(authorId, { title: delSecondTitle, body: 'Body' })
              const delSlug2 = artDel2.slug
              let delSecondErr: unknown
              const [delFirstOutcome] = await withTransaction(() =>
                Promise.all([
                  deleteArticle(delSlug2, authorId),
                  createComment('article', delSlug2, readerId, {
                    body: `Denied comment after delete ${attempt}`,
                  }).catch((err: unknown) => {
                    delSecondErr = err
                    return null
                  }),
                ]),
              )
              expect(delFirstOutcome).toEqual({ status: 'ok', article: true })
              expect(delSecondErr).toBeInstanceOf(CommentResourceAccessError)
              const reuserDel2 = await createArticle(otherAuthorId, {
                title: delSecondTitle,
                body: 'Replacement after delete-first race',
              })
              expect(reuserDel2.slug).toBe(delSlug2)
              expect((await mounted.call(`/article/${delSlug2}/comments/count`)).body).toEqual({
                count: 0,
              })
            }
          }

          // 3. M1-R16: Re-entrancy guard prevents deadlock when a custom comment access policy
          // awaits `updateArticle()` inside an existing `withTransaction()`.
          const reentrantArt = await createArticle(authorId, {
            title: `${prefix} Reentrant Policy Post`,
            body: 'Initial body',
            description: 'Before policy',
          })
          let policyUpdates = 0
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy(
            'article',
            async (ctx) => {
              if (ctx.action === 'create') {
                policyUpdates += 1
                const updated = await updateArticle(reentrantArt.slug, authorId, {
                  description: 'Updated inside policy',
                })
                expect(updated.status).toBe('ok')
              }
              return checkArticleResourceAccess(ctx)
            },
            { resolveResourceId: resolveArticleResourceId },
          )

          const reentrantCreated = await withTransaction(() =>
            createComment('article', reentrantArt.slug, readerId, {
              body: 'Comment created with re-entrant policy updateArticle',
            }),
          )
          expect(policyUpdates).toBe(1)
          expect(reentrantCreated.resourceId).toBe(reentrantArt.id)
          expect(reentrantCreated.number).toBeGreaterThan(0)
          expect((await getArticleBySlug(reentrantArt.slug))?.description).toBe(
            'Updated inside policy',
          )

          // 4. H1-R17 + H2-R17: Revocable recursive-lock tree invariants on SQLite and PGlite:
          // (a) Concurrent sibling renames inside a custom policy serialize on the parent frame's
          //     tail so only one succeeds and a replacement article inherits 0 comments.
          // (b) A deferred mutation captured inside a custom policy and triggered AFTER the owner
          //     releases sees `active === false` and serializes on the top-level tx queue.
          // (c) An unawaited nested mutation started inside a custom policy drains before the outer
          //     lock releases to the next top-level mutation.
          for (const mode of ['disabled', 'identity'] as const) {
            // (a) Concurrent siblings inside a custom policy.
            const nestedTargetTitle = `${prefix} NestedSiblings ${mode}`
            const nestedBTitle = `${prefix} NestedSiblingsB ${mode}`
            const nestedCTitle = `${prefix} NestedSiblingsC ${mode}`
            const nestedTarget = await createArticle(authorId, {
              title: nestedTargetTitle,
              body: 'Body',
            })
            const nestedTargetSlug = nestedTarget.slug
            const triggerArt = await createArticle(authorId, {
              title: `${prefix} NestedTrigger ${mode}`,
              body: 'Trigger',
            })

            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy('article', checkArticleResourceAccess, {
              resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
            })
            await createComment('article', nestedTargetSlug, readerId, {
              body: `Original comment on nested sibling target (${mode})`,
            })

            let nestedResults: Array<{ status: string; slug?: string }> = []
            registerResourceAccessPolicy(
              'article',
              async (ctx) => {
                if (ctx.action === 'create' && ctx.resourceId === triggerArt.slug) {
                  const [rB, rC] = await Promise.all([
                    updateArticle(nestedTargetSlug, authorId, {
                      title: nestedBTitle,
                      preserveSlug: false,
                    }),
                    updateArticle(nestedTargetSlug, authorId, {
                      title: nestedCTitle,
                      preserveSlug: false,
                    }),
                  ])
                  nestedResults = [
                    { status: rB.status, slug: rB.status === 'ok' ? rB.article.slug : undefined },
                    { status: rC.status, slug: rC.status === 'ok' ? rC.article.slug : undefined },
                  ]
                }
                return checkArticleResourceAccess(ctx)
              },
              { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
            )

            await withTransaction(() =>
              createComment('article', triggerArt.slug, readerId, {
                body: `Trigger nested siblings (${mode})`,
              }),
            )

            const nestedOk = nestedResults.filter((r) => r.status === 'ok')
            const nestedMiss = nestedResults.filter((r) => r.status === 'not_found')
            expect(nestedOk).toHaveLength(1)
            expect(nestedMiss).toHaveLength(1)
            const nestedWinnerSlug = nestedOk[0]!.slug!
            const nestedLoserTitle =
              nestedWinnerSlug.includes('nested-siblings-b') ||
              nestedWinnerSlug.includes('nestedsiblingsb')
                ? nestedCTitle
                : nestedBTitle

            const nestedReuserOrig = await createArticle(otherAuthorId, {
              title: nestedTargetTitle,
              body: 'Replacement claiming nested orig slug',
            })
            expect(nestedReuserOrig.slug).toBe(nestedTargetSlug)
            const nestedReuserLoser = await createArticle(otherAuthorId, {
              title: nestedLoserTitle,
              body: 'Replacement claiming nested loser slug',
            })
            expect(
              (await mounted.call(`/article/${nestedTargetSlug}/comments/count`)).body,
            ).toEqual({
              count: 0,
            })
            expect(
              (await mounted.call(`/article/${nestedReuserLoser.slug}/comments/count`)).body,
            ).toEqual({ count: 0 })
            expect(
              (await mounted.call(`/article/${nestedWinnerSlug}/comments/count`)).body,
            ).toEqual({
              count: 1,
            })

            // (b) Deferred/escaped mutation captured inside policy and fired AFTER owner returns.
            const escapedTitle = `${prefix} EscapedTarget ${mode}`
            const escapedBTitle = `${prefix} EscapedTargetB ${mode}`
            const escapedCTitle = `${prefix} EscapedTargetC ${mode}`
            const escapedTarget = await createArticle(authorId, {
              title: escapedTitle,
              body: 'Body',
            })
            const escapedSlug = escapedTarget.slug
            const escapedTrigger = await createArticle(authorId, {
              title: `${prefix} EscapedTrigger ${mode}`,
              body: 'Trigger',
            })

            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy('article', checkArticleResourceAccess, {
              resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId,
            })
            await createComment('article', escapedSlug, readerId, {
              body: `Original comment on escaped target (${mode})`,
            })

            let releaseDeferred!: () => void
            const deferredGate = new Promise<void>((resolve) => {
              releaseDeferred = resolve
            })
            let deferredRenamePromise:
              Promise<Awaited<ReturnType<typeof updateArticle>>> | undefined

            registerResourceAccessPolicy(
              'article',
              async (ctx) => {
                if (ctx.action === 'create' && ctx.resourceId === escapedTrigger.slug) {
                  // Capture ALS context inside the policy; mutation fires only AFTER createComment returns.
                  deferredRenamePromise = deferredGate.then(() =>
                    updateArticle(escapedSlug, authorId, {
                      title: escapedBTitle,
                      preserveSlug: false,
                    }),
                  )
                }
                return checkArticleResourceAccess(ctx)
              },
              { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
            )

            const [deferredOutcome, topLevelOutcome] = await withTransaction(async () => {
              await createComment('article', escapedTrigger.slug, readerId, {
                body: `Schedule deferred callback (${mode})`,
              })
              // Owner has now released its lock frame (`active === false`). Fire deferred rename
              // concurrently with a top-level rename on the exact same shared transaction!
              releaseDeferred()
              return Promise.all([
                deferredRenamePromise!,
                updateArticle(escapedSlug, authorId, {
                  title: escapedCTitle,
                  preserveSlug: false,
                }),
              ])
            })

            const escapedOk = [deferredOutcome, topLevelOutcome].filter((r) => r.status === 'ok')
            const escapedMiss = [deferredOutcome, topLevelOutcome].filter(
              (r) => r.status === 'not_found',
            )
            expect(escapedOk).toHaveLength(1)
            expect(escapedMiss).toHaveLength(1)
            const escapedWinnerSlug =
              escapedOk[0]!.status === 'ok' ? escapedOk[0]!.article.slug : ''
            const escapedLoserTitle = escapedWinnerSlug.includes('escapedtargetb')
              ? escapedCTitle
              : escapedBTitle

            const escapedReuserOrig = await createArticle(otherAuthorId, {
              title: escapedTitle,
              body: 'Replacement claiming escaped orig slug',
            })
            expect(escapedReuserOrig.slug).toBe(escapedSlug)
            const escapedReuserLoser = await createArticle(otherAuthorId, {
              title: escapedLoserTitle,
              body: 'Replacement claiming escaped loser slug',
            })
            expect((await mounted.call(`/article/${escapedSlug}/comments/count`)).body).toEqual({
              count: 0,
            })
            expect(
              (await mounted.call(`/article/${escapedReuserLoser.slug}/comments/count`)).body,
            ).toEqual({ count: 0 })
            expect(
              (await mounted.call(`/article/${escapedWinnerSlug}/comments/count`)).body,
            ).toEqual({ count: 1 })
          }

          // (c) Unawaited child started inside custom policy drains before outer lock releases to
          // the next top-level mutation.
          const drainTitle = `${prefix} DrainUnawaited`
          const drainArt = await createArticle(authorId, { title: drainTitle, body: 'Body' })
          const drainTrigger = await createArticle(authorId, {
            title: `${prefix} DrainTrigger`,
            body: 'Trigger',
          })
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          let unawaitedDone = false
          let topLevelSawUnawaitedDone = false
          registerResourceAccessPolicy(
            'article',
            async (ctx) => {
              if (ctx.action === 'create' && ctx.resourceId === drainTrigger.slug) {
                // Kick off a nested update WITHOUT awaiting it before returning from the policy.
                void updateArticle(drainArt.slug, authorId, {
                  title: `${prefix} DrainMoved`,
                  preserveSlug: false,
                }).then(() => {
                  unawaitedDone = true
                })
              }
              return checkArticleResourceAccess(ctx)
            },
            { resolveResourceId: null },
          )

          await withTransaction(() =>
            Promise.all([
              createComment('article', drainTrigger.slug, readerId, {
                body: 'Starts unawaited nested rename',
              }),
              updateArticle(drainArt.slug, authorId, {
                title: `${prefix} DrainTopLevel`,
                preserveSlug: false,
              }).then((res) => {
                topLevelSawUnawaitedDone = unawaitedDone
                expect(res.status).toBe('not_found')
                return res
              }),
            ]),
          )
          expect(unawaitedDone).toBe(true)
          expect(topLevelSawUnawaitedDone).toBe(true)

          // 5. H1-R18: Unawaited nested rename/delete of the target article started inside a custom
          // comment access policy across ticks = 0..80 must NEVER transfer comments onto a replacement
          // article (under both disabled and identity resolution), while an unawaited body update
          // that preserves the slug still allows creation cleanly.
          const yieldTicks = async (count: number) => {
            for (let i = 0; i < count; i += 1) {
              await Promise.resolve()
            }
          }

          for (const mode of ['disabled', 'identity'] as const) {
            // (a) Unawaited body-only update preserving slug still succeeds cleanly.
            const bodyKeepArt = await createArticle(authorId, {
              title: `${prefix} UnawaitedBodyKeep ${mode}`,
              body: 'Before body',
            })
            let unawaitedBodyPromise: Promise<unknown> | undefined
            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy(
              'article',
              async (ctx) => {
                if (ctx.action === 'create' && ctx.resourceId === bodyKeepArt.slug) {
                  unawaitedBodyPromise = updateArticle(bodyKeepArt.slug, authorId, {
                    body: 'Updated body in unawaited child',
                  })
                }
                return checkArticleResourceAccess(ctx)
              },
              { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
            )
            const keptComment = await withTransaction(() =>
              createComment('article', bodyKeepArt.slug, readerId, {
                body: `Comment allowed with unawaited body update (${mode})`,
              }),
            )
            await unawaitedBodyPromise
            expect(keptComment.id).toBeTruthy()
            expect((await getArticleBySlug(bodyKeepArt.slug))?.body).toBe(
              'Updated body in unawaited child',
            )

            // (b) Sweep ticks = 0..80 for unawaited rename (and representative ticks for delete)
            // inside a shared transaction: 0 comments may ever transfer to a replacement article.
            for (let ticks = 0; ticks <= 80; ticks += 1) {
              const tickTitle = `${prefix} Tick ${mode} ${ticks}`
              const tickMovedTitle = `${prefix} TickMoved ${mode} ${ticks}`
              const tickArt = await createArticle(authorId, { title: tickTitle, body: 'Body' })
              const tickOldSlug = tickArt.slug
              let unawaitedRename: Promise<Awaited<ReturnType<typeof updateArticle>>> | undefined

              clearResourceAccessPolicies()
              registerResourceTypeAlias('articles', 'article')
              registerResourceAccessPolicy(
                'article',
                async (ctx) => {
                  if (ctx.action === 'create' && ctx.resourceId === tickOldSlug) {
                    unawaitedRename = yieldTicks(ticks).then(() =>
                      updateArticle(tickOldSlug, authorId, {
                        title: tickMovedTitle,
                        preserveSlug: false,
                      }),
                    )
                  }
                  return checkArticleResourceAccess(ctx)
                },
                { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
              )

              let createdOrDenied: 'created' | 'denied' = 'created'
              let movedSlug = ''
              await withTransaction(async () => {
                try {
                  await createComment('article', tickOldSlug, readerId, {
                    body: `Tick ${ticks} comment`,
                  })
                } catch (err) {
                  expect(err).toBeInstanceOf(CommentResourceAccessError)
                  createdOrDenied = 'denied'
                }
                const renameRes = await unawaitedRename!
                expect(renameRes.status).toBe('ok')
                if (renameRes.status === 'ok') movedSlug = renameRes.article.slug
              })

              const replacement = await createArticle(otherAuthorId, {
                title: tickTitle,
                body: 'Replacement claiming old slug',
              })
              expect(replacement.slug).toBe(tickOldSlug)
              expect(await getCommentCount('article', tickOldSlug)).toBe(0)
              expect(movedSlug).toBeTruthy()
              expect(await getCommentCount('article', movedSlug)).toBe(
                createdOrDenied === 'created' ? 1 : 0,
              )
            }

            // (c) Unawaited delete inside policy across ticks = 0, 1, 5, 35, 60: 0 comments transfer.
            for (const ticks of [0, 1, 5, 35, 60]) {
              const delTickTitle = `${prefix} DelTick ${mode} ${ticks}`
              const delTickArt = await createArticle(authorId, {
                title: delTickTitle,
                body: 'Body',
              })
              const delTickSlug = delTickArt.slug
              let unawaitedDel: Promise<Awaited<ReturnType<typeof deleteArticle>>> | undefined

              clearResourceAccessPolicies()
              registerResourceTypeAlias('articles', 'article')
              registerResourceAccessPolicy(
                'article',
                async (ctx) => {
                  if (ctx.action === 'create' && ctx.resourceId === delTickSlug) {
                    unawaitedDel = yieldTicks(ticks).then(() =>
                      deleteArticle(delTickSlug, authorId),
                    )
                  }
                  return checkArticleResourceAccess(ctx)
                },
                { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
              )

              await withTransaction(async () => {
                try {
                  await createComment('article', delTickSlug, readerId, {
                    body: `DelTick ${ticks} comment`,
                  })
                } catch (err) {
                  expect(err).toBeInstanceOf(CommentResourceAccessError)
                }
                expect(await unawaitedDel!).toEqual({ status: 'ok', article: true })
              })

              const replacementDel = await createArticle(otherAuthorId, {
                title: delTickTitle,
                body: 'Replacement claiming deleted slug',
              })
              expect(replacementDel.slug).toBe(delTickSlug)
              expect(await getCommentCount('article', delTickSlug)).toBe(0)
            }

            // 6. Probe 1 (R19): Slug swap inside custom comment policy (`A -> moved`, `B -> A.slug`)
            // must be rejected with CommentResourceAccessError so article B (different UUID) NEVER
            // inherits article A's comment.
            const swapATitle = `${prefix} SwapFirst ${mode}`
            const swapAMovedTitle = `${prefix} SwapMoved ${mode}`
            const swapBTitle = `${prefix} SwapSecond ${mode}`
            const artA = await createArticle(authorId, { title: swapATitle, body: 'Article A' })
            const artB = await createArticle(otherAuthorId, {
              title: swapBTitle,
              body: 'Article B',
            })
            const originalASlug = artA.slug
            const originalBSlug = artB.slug

            clearResourceAccessPolicies()
            registerResourceTypeAlias('articles', 'article')
            registerResourceAccessPolicy(
              'article',
              async (ctx) => {
                if (ctx.action === 'create' && ctx.resourceId === originalASlug) {
                  const [moveA, claimB] = await Promise.all([
                    updateArticle(originalASlug, authorId, {
                      title: swapAMovedTitle,
                      preserveSlug: false,
                    }),
                    updateArticle(originalBSlug, otherAuthorId, {
                      title: swapATitle,
                      preserveSlug: false,
                    }),
                  ])
                  expect(moveA.status).toBe('ok')
                  expect(claimB.status).toBe('ok')
                  if (claimB.status === 'ok') expect(claimB.article.slug).toBe(originalASlug)
                }
                return checkArticleResourceAccess(ctx)
              },
              { resolveResourceId: mode === 'disabled' ? null : ({ resourceId }) => resourceId },
            )

            let swapCreateErr: unknown
            await withTransaction(async () => {
              try {
                await createComment('article', originalASlug, readerId, {
                  body: `Must not land on swapped article B (${mode})`,
                })
              } catch (err) {
                swapCreateErr = err
              }
            })
            expect(swapCreateErr).toBeInstanceOf(CommentResourceAccessError)

            expect((await getArticleBySlug(originalASlug))?.id).toBe(artB.id)
            expect(await getCommentCount('article', originalASlug)).toBe(0)
          }

          // 7. Probe 2 (R19): Re-entrant `updateArticle` / `deleteArticle` invoked inside a custom
          // `resolveResourceId` callback during outer `updateArticle` and outer `deleteArticle`
          // must re-read the fresh article slug before mutating comments/articles.
          // (a) Outer `updateArticle` with re-entrant rename inside `resolveResourceId`.
          const reentRenameTitle = `${prefix} OuterRename`
          const reentInnerTitle = `${prefix} InnerRename`
          const reentFinalTitle = `${prefix} FinalRename`
          const reentRenameArt = await createArticle(authorId, {
            title: reentRenameTitle,
            body: 'Body',
          })
          const outerSlug = reentRenameArt.slug
          let innerRenameSlug = ''
          let armRenameReenter = false
          let triggeredRenameOnce = false

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armRenameReenter && !triggeredRenameOnce && resourceId === outerSlug) {
                triggeredRenameOnce = true
                const innerRes = await updateArticle(outerSlug, authorId, {
                  title: reentInnerTitle,
                  preserveSlug: false,
                })
                expect(innerRes.status).toBe('ok')
                if (innerRes.status === 'ok') innerRenameSlug = innerRes.article.slug
              }
              return resourceId
            },
          })
          await createComment('article', outerSlug, readerId, {
            body: 'Comment following re-entrant resolver rename',
          })
          armRenameReenter = true

          const finalRenameRes = await updateArticle(outerSlug, authorId, {
            title: reentFinalTitle,
            preserveSlug: false,
          })
          expect(finalRenameRes.status).toBe('ok')
          if (finalRenameRes.status !== 'ok') return
          const finalRenameSlug = finalRenameRes.article.slug
          expect(innerRenameSlug).toBeTruthy()
          expect(finalRenameSlug).not.toBe(innerRenameSlug)

          const reuserInnerRename = await createArticle(otherAuthorId, {
            title: reentInnerTitle,
            body: 'Replacement claiming intermediate inner-rename slug',
          })
          expect(reuserInnerRename.slug).toBe(innerRenameSlug)
          expect(await getCommentCount('article', innerRenameSlug)).toBe(0)
          expect(await getCommentCount('article', finalRenameSlug)).toBe(1)

          // (b) Outer `deleteArticle` with re-entrant rename inside `resolveResourceId`.
          const reentDelTitle = `${prefix} OuterDelete`
          const reentDelInnerTitle = `${prefix} InnerDelete`
          const reentDelArt = await createArticle(authorId, { title: reentDelTitle, body: 'Body' })
          const outerDelSlug = reentDelArt.slug
          let innerDelSlug = ''
          let armDelReenter = false
          let triggeredDelOnce = false

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armDelReenter && !triggeredDelOnce && resourceId === outerDelSlug) {
                triggeredDelOnce = true
                const innerRes = await updateArticle(outerDelSlug, authorId, {
                  title: reentDelInnerTitle,
                  preserveSlug: false,
                })
                expect(innerRes.status).toBe('ok')
                if (innerRes.status === 'ok') innerDelSlug = innerRes.article.slug
              }
              return resourceId
            },
          })
          await createComment('article', outerDelSlug, readerId, {
            body: 'Comment deleted after re-entrant resolver rename',
          })
          armDelReenter = true

          expect(await deleteArticle(outerDelSlug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          expect(innerDelSlug).toBeTruthy()
          expect(await getArticleBySlug(innerDelSlug)).toBeNull()

          const reuserInnerDel = await createArticle(otherAuthorId, {
            title: reentDelInnerTitle,
            body: 'Replacement claiming inner-delete slug',
          })
          expect(reuserInnerDel.slug).toBe(innerDelSlug)
          expect(await getCommentCount('article', innerDelSlug)).toBe(0)

          // (c) Outer `updateArticle` when re-entrant `resolveResourceId` deletes the article -> not_found.
          const reentGhostArt = await createArticle(authorId, {
            title: `${prefix} GhostOuter`,
            body: 'Body',
          })
          const ghostSlug = reentGhostArt.slug
          let triggeredGhostOnce = false
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (!triggeredGhostOnce && resourceId === ghostSlug) {
                triggeredGhostOnce = true
                expect(await deleteArticle(ghostSlug, authorId)).toEqual({
                  status: 'ok',
                  article: true,
                })
              }
              return resourceId
            },
          })
          expect(
            await updateArticle(ghostSlug, authorId, {
              title: `${prefix} GhostRenamed`,
              preserveSlug: false,
            }),
          ).toEqual({ status: 'not_found' })

          // 8. Round 20 (Verified resolver): Custom `resolveResourceId` re-entrantly renames
          // `initial -> intermediate` and then checks `findArticleRow(resourceId)` (returning `null`
          // for the stale `'initial'` slug). Both outer `updateArticle` and outer `deleteArticle`
          // must re-evaluate `resolveArticleSlugCommentMode` on the fresh `'intermediate'` row so
          // comments move/delete cleanly and replacement articles inherit 0 comments.
          const verRenameTitle = `${prefix} VerifiedInitialRename`
          const verRenameMidTitle = `${prefix} VerifiedIntermediateRename`
          const verRenameFinalTitle = `${prefix} VerifiedFinalRename`
          const verRenameArt = await createArticle(authorId, {
            title: verRenameTitle,
            body: 'Body',
          })
          const verInitSlug = verRenameArt.slug
          let verMidSlug = ''
          let armVerRename = false
          let didVerRename = false

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armVerRename && !didVerRename && resourceId === verInitSlug) {
                didVerRename = true
                const mid = await updateArticle(verInitSlug, authorId, {
                  title: verRenameMidTitle,
                  preserveSlug: false,
                })
                expect(mid.status).toBe('ok')
                if (mid.status === 'ok') verMidSlug = mid.article.slug
              }
              const exists = await getArticleBySlug(resourceId, authorId)
              return exists ? resourceId : null
            },
          })
          await createComment('article', verInitSlug, readerId, {
            body: 'Comment on verified-resolver rename',
          })
          armVerRename = true

          const verFinal = await updateArticle(verInitSlug, authorId, {
            title: verRenameFinalTitle,
            preserveSlug: false,
          })
          expect(verFinal.status).toBe('ok')
          if (verFinal.status !== 'ok') return
          expect(verMidSlug).toBeTruthy()
          const verMidReuser = await createArticle(otherAuthorId, {
            title: verRenameMidTitle,
            body: 'Replacement claiming intermediate verified slug',
          })
          expect(verMidReuser.slug).toBe(verMidSlug)
          expect(await getCommentCount('article', verMidSlug)).toBe(0)
          expect(await getCommentCount('article', verFinal.article.slug)).toBe(1)

          // (b) Same verified resolver during outer `deleteArticle`.
          const verDelTitle = `${prefix} VerifiedInitialDelete`
          const verDelMidTitle = `${prefix} VerifiedIntermediateDelete`
          const verDelArt = await createArticle(authorId, { title: verDelTitle, body: 'Body' })
          const verDelInitSlug = verDelArt.slug
          let verDelMidSlug = ''
          let armVerDel = false
          let didVerDel = false

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armVerDel && !didVerDel && resourceId === verDelInitSlug) {
                didVerDel = true
                const mid = await updateArticle(verDelInitSlug, authorId, {
                  title: verDelMidTitle,
                  preserveSlug: false,
                })
                expect(mid.status).toBe('ok')
                if (mid.status === 'ok') verDelMidSlug = mid.article.slug
              }
              const exists = await getArticleBySlug(resourceId, authorId)
              return exists ? resourceId : null
            },
          })
          await createComment('article', verDelInitSlug, readerId, {
            body: 'Comment on verified-resolver delete',
          })
          armVerDel = true

          expect(await deleteArticle(verDelInitSlug, authorId)).toEqual({
            status: 'ok',
            article: true,
          })
          expect(verDelMidSlug).toBeTruthy()
          expect(await getArticleBySlug(verDelMidSlug)).toBeNull()
          const verDelMidReuser = await createArticle(otherAuthorId, {
            title: verDelMidTitle,
            body: 'Replacement claiming intermediate verified delete slug',
          })
          expect(verDelMidReuser.slug).toBe(verDelMidSlug)
          expect(await getCommentCount('article', verDelMidSlug)).toBe(0)

          // 9. Round 21 edge cases:
          // (a) `additional-check`: nested `authorizeCommentResource('article', b.slug, ...)` inside
          // custom policy must NOT overwrite `frame.prePolicyArticleId` before a slug swap.
          const addATitle = `${prefix} AddCheckA`
          const addAMovedTitle = `${prefix} AddCheckAMoved`
          const addBTitle = `${prefix} AddCheckB`
          const addA = await createArticle(authorId, { title: addATitle, body: 'A' })
          const addB = await createArticle(otherAuthorId, { title: addBTitle, body: 'B' })
          const addASlug = addA.slug
          const addBSlug = addB.slug
          let addCheckErr: unknown

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy(
            'article',
            async (ctx) => {
              if (ctx.action === 'create' && ctx.resourceId === addASlug) {
                // Inner auth check on B must NOT clobber A's prePolicyArticleId!
                await authorizeCommentResource('article', addBSlug, 'create', readerId)
                const [mA, mB] = await Promise.all([
                  updateArticle(addASlug, authorId, { title: addAMovedTitle, preserveSlug: false }),
                  updateArticle(addBSlug, otherAuthorId, { title: addATitle, preserveSlug: false }),
                ])
                expect(mA.status).toBe('ok')
                expect(mB.status).toBe('ok')
              }
              return checkArticleResourceAccess(ctx)
            },
            { resolveResourceId: null },
          )
          await withTransaction(async () => {
            try {
              await createComment('article', addASlug, readerId, {
                body: 'Must reject after additional-check + slug swap',
              })
            } catch (err) {
              addCheckErr = err
            }
          })
          expect(addCheckErr).toBeInstanceOf(CommentResourceAccessError)
          expect((await getArticleBySlug(addASlug))?.id).toBe(addB.id)
          expect(await getCommentCount('article', addASlug)).toBe(0)

          // (b) `resolver`: slug swap performed INSIDE `resolveResourceId` BEFORE policy evaluation
          // must still be caught by `beforeArticleId` (which precedes `frame.prePolicyArticleId`).
          const resSwapATitle = `${prefix} ResSwapA`
          const resSwapAMovedTitle = `${prefix} ResSwapAMoved`
          const resSwapBTitle = `${prefix} ResSwapB`
          const resSwapA = await createArticle(authorId, { title: resSwapATitle, body: 'A' })
          const resSwapB = await createArticle(otherAuthorId, { title: resSwapBTitle, body: 'B' })
          const resSwapASlug = resSwapA.slug
          const resSwapBSlug = resSwapB.slug
          let resSwapTriggered = false
          let resSwapErr: unknown

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (!resSwapTriggered && resourceId === resSwapASlug) {
                resSwapTriggered = true
                const [mA, mB] = await Promise.all([
                  updateArticle(resSwapASlug, authorId, {
                    title: resSwapAMovedTitle,
                    preserveSlug: false,
                  }),
                  updateArticle(resSwapBSlug, otherAuthorId, {
                    title: resSwapATitle,
                    preserveSlug: false,
                  }),
                ])
                expect(mA.status).toBe('ok')
                expect(mB.status).toBe('ok')
              }
              return resourceId
            },
          })
          await withTransaction(async () => {
            try {
              await createComment('article', resSwapASlug, readerId, {
                body: 'Must reject after swap inside resolveResourceId',
              })
            } catch (err) {
              resSwapErr = err
            }
          })
          expect(resSwapErr).toBeInstanceOf(CommentResourceAccessError)
          expect((await getArticleBySlug(resSwapASlug))?.id).toBe(resSwapB.id)
          expect(await getCommentCount('article', resSwapASlug)).toBe(0)

          // (c) `steps: 8` settles cleanly under bound 64, and unbounded recursive renames (> 64)
          // fail closed instead of falling through with a stale slug.
          const step8Title = `${prefix} Step8Init`
          const step8Art = await createArticle(authorId, { title: step8Title, body: 'Body' })
          let step8Remaining = 8
          let lastStep8Slug = step8Art.slug
          let armStep8 = false
          let insideStep8Nested = false

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (
                armStep8 &&
                !insideStep8Nested &&
                step8Remaining > 0 &&
                resourceId === lastStep8Slug
              ) {
                const stepNum = 9 - step8Remaining
                step8Remaining -= 1
                insideStep8Nested = true
                try {
                  const moved = await updateArticle(resourceId, authorId, {
                    title: `${prefix} Step8Mid ${stepNum}`,
                    preserveSlug: false,
                  })
                  expect(moved.status).toBe('ok')
                  if (moved.status === 'ok') lastStep8Slug = moved.article.slug
                } finally {
                  insideStep8Nested = false
                }
              }
              return (await getArticleBySlug(resourceId, authorId)) ? resourceId : null
            },
          })
          await createComment('article', step8Art.slug, readerId, {
            body: 'Comment surviving 8 chained re-entrant renames',
          })
          armStep8 = true
          const step8Final = await updateArticle(step8Art.slug, authorId, {
            title: `${prefix} Step8Final`,
            preserveSlug: false,
          })
          expect(step8Final.status).toBe('ok')
          if (step8Final.status !== 'ok') return
          const step8Reuser = await createArticle(otherAuthorId, {
            title: `${prefix} Step8Mid 8`,
            body: 'Replacement claiming 8th intermediate slug',
          })
          expect(step8Reuser.slug).toBe(lastStep8Slug)
          expect(await getCommentCount('article', lastStep8Slug)).toBe(0)
          expect(await getCommentCount('article', step8Final.article.slug)).toBe(1)

          // Unbounded nested renames (> 64) fail closed and roll back cleanly.
          const runawayTitle = `${prefix} RunawayInit`
          const runawayArt = await createArticle(authorId, { title: runawayTitle, body: 'Body' })
          let runawayCount = 0
          let armRunaway = false
          let insideRunawayNested = false
          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armRunaway && !insideRunawayNested) {
                runawayCount += 1
                insideRunawayNested = true
                try {
                  await updateArticle(resourceId, authorId, {
                    title: `${prefix} RunawayStep ${runawayCount}`,
                    preserveSlug: false,
                  })
                } finally {
                  insideRunawayNested = false
                }
              }
              return (await getArticleBySlug(resourceId, authorId)) ? resourceId : null
            },
          })
          await createComment('article', runawayArt.slug, readerId, {
            body: 'Comment protected by fail-closed settle bound',
          })
          armRunaway = true
          await expect(
            updateArticle(runawayArt.slug, authorId, {
              title: `${prefix} RunawayFinal`,
              preserveSlug: false,
            }),
          ).rejects.toThrow(/did not settle/i)
          armRunaway = false
          expect((await getArticleBySlug(runawayArt.slug))?.id).toBe(runawayArt.id)
          expect(await getCommentCount('article', runawayArt.slug)).toBe(1)

          // 10. Round 22b: A sibling mutation joining `frame.tail` *during* `drainTailUntilStable`
          // must be awaited to completion and trigger the next settle pass cleanly (`replacementCount === 0`).
          const drainJoinInitTitle = `${prefix} DrainJoinInit`
          const drainJoinMid1Title = `${prefix} DrainJoinMid1`
          const drainJoinMid2Title = `${prefix} DrainJoinMid2`
          const drainJoinFinalTitle = `${prefix} DrainJoinFinal`
          const drainJoinArt = await createArticle(authorId, {
            title: drainJoinInitTitle,
            body: 'Body',
          })
          const drainJoinInitSlug = drainJoinArt.slug
          const expectedMid1Slug = drainJoinMid1Title.toLowerCase().replace(/\s+/g, '-')
          let drainJoinMid1Slug = ''
          let drainJoinMid2Slug = ''
          let secondJoinedDuringDrain = false
          let armDrainJoin = false
          let drainJoinStage = 0
          let triggerSiblingDuringDrain: (() => void) | null = null
          let firstNestedPromise: Promise<unknown> | null = null
          let secondNestedPromise: Promise<unknown> | null = null

          clearResourceAccessPolicies()
          registerResourceTypeAlias('articles', 'article')
          registerResourceAccessPolicy('article', checkArticleResourceAccess, {
            resolveResourceId: async ({ resourceId }) => {
              if (armDrainJoin && drainJoinStage === 0 && resourceId === drainJoinInitSlug) {
                drainJoinStage = 1
                // Schedule a second sibling inside the outer frame's ALS context that attaches
                // strictly while outer `settleArticleCommentModes` is awaiting `firstNested`.
                const siblingReady = new Promise<void>((resolve) => {
                  triggerSiblingDuringDrain = resolve
                })
                secondNestedPromise = siblingReady.then(async () => {
                  secondJoinedDuringDrain = true
                  const mid2 = await updateArticle(expectedMid1Slug, authorId, {
                    title: drainJoinMid2Title,
                    preserveSlug: false,
                  })
                  expect(mid2.status).toBe('ok')
                  if (mid2.status === 'ok') drainJoinMid2Slug = mid2.article.slug
                })
                firstNestedPromise = updateArticle(drainJoinInitSlug, authorId, {
                  title: drainJoinMid1Title,
                  preserveSlug: false,
                }).then((mid1) => {
                  expect(mid1.status).toBe('ok')
                  if (mid1.status === 'ok') drainJoinMid1Slug = mid1.article.slug
                })
              } else if (armDrainJoin && drainJoinStage === 1 && resourceId === drainJoinInitSlug) {
                // Inside `firstNested`'s own settle pass while outer is suspended on `firstNested`'s
                // tail gate: fire the trigger so `secondNested` attaches to outer `frame.tail` now!
                drainJoinStage = 2
                triggerSiblingDuringDrain?.()
                await Promise.resolve()
              }
              return (await getArticleBySlug(resourceId, authorId)) ? resourceId : null
            },
          })
          await createComment('article', drainJoinInitSlug, readerId, {
            body: 'Comment surviving mid-drain sibling join',
          })
          armDrainJoin = true

          const drainJoinFinal = await updateArticle(drainJoinInitSlug, authorId, {
            title: drainJoinFinalTitle,
            preserveSlug: false,
          })
          await Promise.all([firstNestedPromise, secondNestedPromise])
          expect(drainJoinFinal.status).toBe('ok')
          if (drainJoinFinal.status !== 'ok') return
          expect(secondJoinedDuringDrain).toBe(true)
          expect(drainJoinMid1Slug).toBe(expectedMid1Slug)
          expect(drainJoinMid2Slug).toBeTruthy()
          expect(drainJoinFinal.article.slug).not.toBe(drainJoinMid2Slug)

          const mid1Reuser = await createArticle(otherAuthorId, {
            title: drainJoinMid1Title,
            body: 'Replacement claiming mid1 slug',
          })
          expect(mid1Reuser.slug).toBe(drainJoinMid1Slug)
          expect(await getCommentCount('article', drainJoinMid1Slug)).toBe(0)

          const mid2Reuser = await createArticle(otherAuthorId, {
            title: drainJoinMid2Title,
            body: 'Replacement claiming mid2 slug',
          })
          expect(mid2Reuser.slug).toBe(drainJoinMid2Slug)
          expect(await getCommentCount('article', drainJoinMid2Slug)).toBe(0)
          expect(await getCommentCount('article', drainJoinFinal.article.slug)).toBe(1)
        } finally {
          await mounted.close()
        }
      }

      // SQLite
      const dir = mkdtempSync(join(tmpdir(), 'mol-cmt-r15-'))
      const savedPath = process.env.SQLITE_PATH
      let localPool: ReturnType<typeof createPool> | null = null
      try {
        const dbPath = join(dir, 'test.sqlite')
        process.env.SQLITE_PATH = dbPath
        const migDir = join(dir, 'migrations')
        mkdirSync(migDir)
        copyFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          join(migDir, '1-articles.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          join(migDir, '2-comment_numbers.sql'),
        )
        copyFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          join(migDir, '3-comments.sql'),
        )
        await createMigrator(migDir)()
        localPool = createPool({ path: dbPath })
        setPool(localPool)
        setStore(createStore(localPool))

        await runRound15Checks('author-1', 'author-2', 'reader-1', 'SQLite R15')
      } finally {
        clearResourceAccessPolicies()
        if (localPool) await localPool.end()
        setPool(pool)
        setStore(createStore(pool))
        if (savedPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = savedPath
        rmSync(dir, { recursive: true, force: true })
      }

      // PGlite
      const pgPool = pglite.createPool({ dataDir: 'memory://' })
      try {
        setPool(pgPool)
        setStore(pglite.createStore(pgPool))
        const articlesSql = readFileSync(
          join(import.meta.dirname, '../../../article/src/__setup__/articles.sql'),
          'utf8',
        )
        const commentsSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comments.sql'),
          'utf8',
        )
        const commentNumbersSql = readFileSync(
          join(import.meta.dirname, '../__setup__/comment_numbers.sql'),
          'utf8',
        )
        for (const sql of [articlesSql, commentsSql, commentNumbersSql]) {
          for (const stmt of sql
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)) {
            await pgPool.query(stmt)
          }
        }

        await runRound15Checks(randomUUID(), randomUUID(), randomUUID(), 'PGlite R15')
      } finally {
        clearResourceAccessPolicies()
        await pgPool.end()
        setPool(pool)
        setStore(createStore(pool))
      }
    },
    60_000,
  )
})
