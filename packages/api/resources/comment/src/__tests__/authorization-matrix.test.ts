/**
 * Real-Express + real-SQLite HTTP authorization matrix tests for
 * `createCommentRouter()` verifying every documented HTTP status and
 * moderation permission outcome:
 * - DELETE: 204 for comment author OR parent-resource owner/moderator under
 *   registered resource access (including deleting another user's or guest's
 *   comment), 403 for signed-in non-owners/non-moderators, 401 when signed out,
 *   and 404 when missing or parent access is closed/denied.
 * - PUT: 200 for comment author only, 403 for non-authors (including parent
 *   resource owners/moderators and guest comments), 401 when signed out, and
 *   404 when missing or parent access is closed/denied.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import type http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import { clearResourceAccessPolicies, registerResourceAccessPolicy } from '../authorizers/index.js'
import { createCommentRouter, type CreateCommentRouterOptions } from '../router.js'
import { createComment, getCommentById } from '../service.js'

const PARENT_OWNER = '00000000-0000-4000-8000-000000000101'
const COMMENT_AUTHOR = '00000000-0000-4000-8000-000000000202'
const STRANGER = '00000000-0000-4000-8000-000000000303'

async function mountRouter(options?: CreateCommentRouterOptions) {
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

  return { call, close }
}

describe('@molecule/api-resource-comment HTTP authorization matrix', () => {
  let dir: string
  let pool: ReturnType<typeof createPool>
  let previousPath: string | undefined
  let cleanups: Array<() => Promise<void>>

  beforeEach(async () => {
    cleanups = []
    unbond('rate-limit')
    clearResourceAccessPolicies()
    dir = mkdtempSync(join(tmpdir(), 'comment-authz-matrix-'))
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

  it('enforces exact DELETE and PUT statuses for comment authors, parent-resource owners, strangers, guests, and signed-out callers', async () => {
    const parents = new Map<string, { ownerId: string; open: boolean }>([
      ['article-pub', { ownerId: PARENT_OWNER, open: true }],
      ['article-closed', { ownerId: PARENT_OWNER, open: false }],
    ])

    registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
      const parent = parents.get(resourceId)
      if (!parent) return false
      if (action === 'moderate') return viewerId === parent.ownerId
      return parent.open
    })

    const mounted = await mountRouter({ allowGuestComments: true, rateLimit: false })
    cleanups.push(mounted.close)

    // Seed two signed-in comments and one guest comment on the open parent resource.
    const authorOwn = await createComment('article', 'article-pub', COMMENT_AUTHOR, {
      body: 'Author will delete this',
    })
    const moderatedByOwner = await createComment('article', 'article-pub', COMMENT_AUTHOR, {
      body: 'Parent owner will moderate this',
    })
    const guestComment = await createComment('article', 'article-pub', null, {
      body: 'Guest comment on article',
      authorName: 'Visitor',
    })

    // Unauthenticated DELETE and PUT return 401.
    expect((await mounted.call(`/comments/${moderatedByOwner.id}`, 'DELETE')).status).toBe(401)
    expect(
      (await mounted.call(`/comments/${moderatedByOwner.id}`, 'PUT', undefined, { body: 'Edit' }))
        .status,
    ).toBe(401)

    // Signed-in non-owner / non-moderator gets 403 on DELETE and PUT; comment survives.
    expect(
      (await mounted.call(`/comments/${moderatedByOwner.id}`, 'DELETE', STRANGER)).status,
    ).toBe(403)
    expect(
      (await mounted.call(`/comments/${moderatedByOwner.id}`, 'PUT', STRANGER, { body: 'Hacked' }))
        .status,
    ).toBe(403)
    expect(await getCommentById(moderatedByOwner.id)).not.toBeNull()

    // Parent-resource owner CANNOT edit another user's or guest's comment (403).
    expect(
      (
        await mounted.call(`/comments/${moderatedByOwner.id}`, 'PUT', PARENT_OWNER, {
          body: 'Owner edit denied',
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await mounted.call(`/comments/${guestComment.id}`, 'PUT', PARENT_OWNER, {
          body: 'Guest edit denied',
        })
      ).status,
    ).toBe(403)

    // Comment author CAN edit their own comment (200) and delete their own comment (204).
    const edited = await mounted.call(`/comments/${authorOwn.id}`, 'PUT', COMMENT_AUTHOR, {
      body: 'Author updated body',
    })
    expect(edited.status).toBe(200)
    expect(edited.body?.body).toBe('Author updated body')

    expect((await mounted.call(`/comments/${authorOwn.id}`, 'DELETE', COMMENT_AUTHOR)).status).toBe(
      204,
    )
    expect(await getCommentById(authorOwn.id)).toBeNull()

    // Parent-resource owner CAN delete another user's comment (204, NOT 403) and guest comments (204).
    expect(
      (await mounted.call(`/comments/${moderatedByOwner.id}`, 'DELETE', PARENT_OWNER)).status,
    ).toBe(204)
    expect(await getCommentById(moderatedByOwner.id)).toBeNull()

    expect(
      (await mounted.call(`/comments/${guestComment.id}`, 'DELETE', PARENT_OWNER)).status,
    ).toBe(204)
    expect(await getCommentById(guestComment.id)).toBeNull()

    // Missing comment ID returns 404 for both DELETE and PUT.
    const missingId = randomUUID()
    expect((await mounted.call(`/comments/${missingId}`, 'DELETE', PARENT_OWNER)).status).toBe(404)
    expect(
      (await mounted.call(`/comments/${missingId}`, 'PUT', COMMENT_AUTHOR, { body: 'Missing' }))
        .status,
    ).toBe(404)

    // Closed/denied parent resource returns 404 even for the comment author and stranger.
    const commentBeforeClose = await createComment('article', 'article-pub', COMMENT_AUTHOR, {
      body: 'Visible before close',
    })
    parents.set('article-pub', { ownerId: PARENT_OWNER, open: false })
    expect(
      (await mounted.call(`/comments/${commentBeforeClose.id}`, 'DELETE', COMMENT_AUTHOR)).status,
    ).toBe(404)
    expect(
      (
        await mounted.call(`/comments/${commentBeforeClose.id}`, 'PUT', COMMENT_AUTHOR, {
          body: 'Blocked when closed',
        })
      ).status,
    ).toBe(404)
    expect(
      (await mounted.call(`/comments/${commentBeforeClose.id}`, 'DELETE', STRANGER)).status,
    ).toBe(404)
    expect(await getCommentById(commentBeforeClose.id)).not.toBeNull()
  })

  it('returns 404 when requireAccessPolicy fails closed with zero registered policies', async () => {
    const comment = await createComment('article', 'a-1', COMMENT_AUTHOR, {
      body: 'Created before closed router',
    })
    const closedMounted = await mountRouter({ requireAccessPolicy: true, rateLimit: false })
    cleanups.push(closedMounted.close)

    expect(
      (await closedMounted.call(`/comments/${comment.id}`, 'DELETE', COMMENT_AUTHOR)).status,
    ).toBe(404)
    expect(
      (
        await closedMounted.call(`/comments/${comment.id}`, 'PUT', COMMENT_AUTHOR, {
          body: 'Closed',
        })
      ).status,
    ).toBe(404)
    expect(await getCommentById(comment.id)).not.toBeNull()
  })

  it('documents the full Express mutation matrix and non-contradictory bystander vs moderator checklist in src/index.ts', () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(indexSrc.includes('\u2014')).toBe(false)

    // Matrix distinguishes every role and status once.
    expect(indexSrc).toMatch(/Unauthenticated/i)
    expect(indexSrc).toMatch(/Hidden draft|Closed parent/i)
    expect(indexSrc).toMatch(/Comment author/i)
    expect(indexSrc).toMatch(/Parent moderator/i)
    expect(indexSrc).toMatch(/bystander/i)
    expect(indexSrc).toMatch(/Guest/i)

    // Checklist must not claim any different signed-in user is denied delete without distinguishing moderator vs bystander.
    const e2eSection = indexSrc.split('@e2e')[1] ?? ''
    expect(e2eSection).not.toMatch(/a DIFFERENT signed-in user gets no edit\/delete controls/i)
    expect(e2eSection).toMatch(/bystander/i)
    expect(e2eSection).toMatch(/moderator/i)
    expect(e2eSection).toContain('204')
    expect(e2eSection).toContain('403')
  })

  it('hides draft parent threads (404) for bystanders and unauthenticated callers while keeping visible published thread roles exact', async () => {
    const parents = new Map<string, { ownerId: string; status: 'draft' | 'published' }>([
      ['doc-draft', { ownerId: PARENT_OWNER, status: 'draft' }],
      ['doc-live', { ownerId: PARENT_OWNER, status: 'published' }],
    ])

    registerResourceAccessPolicy('document', ({ resourceId, action, viewerId }) => {
      const parent = parents.get(resourceId)
      if (!parent) return false
      if (action === 'create') return parent.status === 'published'
      if (action === 'moderate') return Boolean(viewerId) && viewerId === parent.ownerId
      return parent.status === 'published' || viewerId === parent.ownerId
    })

    const mounted = await mountRouter({ allowGuestComments: true, rateLimit: false })
    cleanups.push(mounted.close)

    // Hidden draft rejects reads and comment creation with 404 (no draft oracle).
    expect((await mounted.call('/document/doc-draft/comments')).status).toBe(404)
    expect((await mounted.call('/document/doc-draft/comments', 'GET', STRANGER)).status).toBe(404)
    expect(
      (
        await mounted.call('/document/doc-draft/comments', 'POST', STRANGER, {
          body: 'Probe draft',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await mounted.call('/document/doc-draft/comments', 'POST', PARENT_OWNER, {
          body: 'Cannot comment on draft',
        })
      ).status,
    ).toBe(404)

    // Published parent enforces exact role separation across author, moderator, bystander, guest, and unauthenticated.
    const live = await mounted.call('/document/doc-live/comments', 'POST', COMMENT_AUTHOR, {
      body: 'Published thread comment',
    })
    expect(live.status).toBe(201)
    const liveId = String(live.body?.id)

    expect(
      (await mounted.call(`/comments/${liveId}`, 'PUT', STRANGER, { body: 'No' })).status,
    ).toBe(403)
    expect((await mounted.call(`/comments/${liveId}`, 'DELETE', STRANGER)).status).toBe(403)
    expect(
      (await mounted.call(`/comments/${liveId}`, 'PUT', PARENT_OWNER, { body: 'No' })).status,
    ).toBe(403)
    expect((await mounted.call(`/comments/${liveId}`, 'DELETE', PARENT_OWNER)).status).toBe(204)
  })
})
