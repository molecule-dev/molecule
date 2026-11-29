/**
 * Real-SQLite integration tests for parent-resource access policies on comments:
 * verifies transactional enforcement in `createComment` and 404 gating across
 * `create`, `list`, `commentCount`, `read`, and `replies`.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { getActiveTransaction, setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import {
  clearResourceAccessPolicies,
  CommentResourceAccessError,
  registerResourceAccessPolicy,
  unregisterResourceAccessPolicy,
} from '../authorizers/index.js'
import { commentCount } from '../handlers/count.js'
import { create } from '../handlers/create.js'
import { list } from '../handlers/list.js'
import { read } from '../handlers/read.js'
import { replies } from '../handlers/replies.js'
import { createComment, getCommentCount } from '../service.js'

const AUTHOR = '00000000-0000-4000-8000-0000000000a1'
const READER = '00000000-0000-4000-8000-0000000000b2'

let dir: string
let pool: ReturnType<typeof createPool>

function mockRes(userId?: string): {
  status: ReturnType<typeof vi.fn>
  json: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
  locals: { session?: { userId: string } }
} {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
    end: vi.fn(),
    locals: userId ? { session: { userId } } : {},
  }
  res.status.mockReturnValue(res)
  res.json.mockReturnValue(res)
  return res
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comment-access-policy-'))
  const migrations = join(dir, 'migrations')
  mkdirSync(migrations)
  const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
  readdirSync(setupDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .forEach((f, idx) => {
      copyFileSync(join(setupDir, f), join(migrations, `${idx + 1}-${f}`))
    })
  const dbPath = join(dir, 'app.db')
  process.env.SQLITE_PATH = dbPath
  await createMigrator(migrations)()
  pool = createPool({ path: dbPath })
  setPool(pool)
  setStore(createStore(pool))
})

afterEach(() => {
  clearResourceAccessPolicies()
})

afterAll(async () => {
  await pool.end()
  rmSync(dir, { recursive: true, force: true })
})

describe('@molecule/api-resource-comment parent-resource access policies (SQLite)', () => {
  it('runs the create access check inside a database transaction and rejects denied parents', async () => {
    const published = new Set<string>(['pub-1'])
    let sawActiveTransaction = false

    registerResourceAccessPolicy('article', ({ resourceId, action }) => {
      if (action === 'create') {
        sawActiveTransaction = getActiveTransaction() !== undefined
      }
      return published.has(resourceId)
    })

    await expect(
      createComment('article', 'draft-1', READER, { body: 'Should be blocked' }),
    ).rejects.toBeInstanceOf(CommentResourceAccessError)
    expect(sawActiveTransaction).toBe(true)
    expect(await getCommentCount('article', 'draft-1')).toBe(0)

    const created = await createComment('article', 'pub-1', READER, { body: 'Allowed comment' })
    expect(created.body).toBe('Allowed comment')
    expect(created.number).toBeGreaterThanOrEqual(1)
    expect(await getCommentCount('article', 'pub-1')).toBe(1)
  })

  it('gates create, list, count, read, and replies handlers with 404 when parent access is denied', async () => {
    const state = new Map<string, { status: 'draft' | 'published'; authorId: string }>([
      ['art-1', { status: 'published', authorId: AUTHOR }],
      ['art-draft', { status: 'draft', authorId: AUTHOR }],
    ])

    registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
      const parent = state.get(resourceId)
      if (!parent) return false
      if (action === 'create') return parent.status === 'published'
      return parent.status === 'published' || parent.authorId === viewerId
    })

    // Cannot create on draft via handler -> 404
    const createDraftRes = mockRes(READER)
    await create(
      {
        params: { resourceType: 'article', resourceId: 'art-draft' },
        body: { body: 'Nope' },
        query: {},
      } as never,
      createDraftRes as never,
    )
    expect(createDraftRes.status).toHaveBeenCalledWith(404)

    // Create comment + reply on published article -> 201
    const parentComment = await createComment('article', 'art-1', READER, { body: 'Top comment' })
    await createComment('article', 'art-1', READER, {
      body: 'Reply body',
      parentId: parentComment.id,
    })

    // Unpublish the article: anonymous & other reader get 404 across list/count/read/replies
    state.set('art-1', { status: 'draft', authorId: AUTHOR })

    const listAnonRes = mockRes()
    await list(
      { params: { resourceType: 'article', resourceId: 'art-1' }, query: {} } as never,
      listAnonRes as never,
    )
    expect(listAnonRes.status).toHaveBeenCalledWith(404)

    const countStrangerRes = mockRes(READER)
    await commentCount(
      { params: { resourceType: 'article', resourceId: 'art-1' }, query: {} } as never,
      countStrangerRes as never,
    )
    expect(countStrangerRes.status).toHaveBeenCalledWith(404)

    const readStrangerRes = mockRes(READER)
    await read(
      { params: { commentId: parentComment.id }, query: {} } as never,
      readStrangerRes as never,
    )
    expect(readStrangerRes.status).toHaveBeenCalledWith(404)

    const repliesStrangerRes = mockRes(READER)
    await replies(
      { params: { commentId: parentComment.id }, query: {} } as never,
      repliesStrangerRes as never,
    )
    expect(repliesStrangerRes.status).toHaveBeenCalledWith(404)

    // The draft's own author can still read list, count, read, and replies
    const listAuthorRes = mockRes(AUTHOR)
    await list(
      { params: { resourceType: 'article', resourceId: 'art-1' }, query: {} } as never,
      listAuthorRes as never,
    )
    expect(listAuthorRes.status).not.toHaveBeenCalledWith(404)
    expect(listAuthorRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ id: parentComment.id })],
      }),
    )

    const repliesAuthorRes = mockRes(AUTHOR)
    await replies(
      { params: { commentId: parentComment.id }, query: {} } as never,
      repliesAuthorRes as never,
    )
    expect(repliesAuthorRes.status).not.toHaveBeenCalledWith(404)
    expect(repliesAuthorRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        total: 1,
      }),
    )
  })

  it('supports wildcard policies and restores open access after unregister', async () => {
    registerResourceAccessPolicy('*', () => false)
    await expect(
      createComment('note', 'n1', READER, { body: 'Blocked by wildcard' }),
    ).rejects.toBeInstanceOf(CommentResourceAccessError)

    registerResourceAccessPolicy('note', () => true)
    const allowed = await createComment('note', 'n1', READER, { body: 'Allowed by specific' })
    expect(allowed.body).toBe('Allowed by specific')

    unregisterResourceAccessPolicy('note')
    unregisterResourceAccessPolicy('*')
    const open = await createComment('note', 'n2', READER, { body: 'Open again' })
    expect(open.body).toBe('Open again')
  })
})
