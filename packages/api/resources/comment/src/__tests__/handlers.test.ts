const {
  mockCreate,
  mockFindById,
  mockFindMany,
  mockFindOne,
  mockCount,
  mockUpdateById,
  mockDeleteById,
  mockGetActiveTransaction,
} = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockFindById: vi.fn(),
  mockFindMany: vi.fn(),
  mockFindOne: vi.fn(),
  mockCount: vi.fn(),
  mockUpdateById: vi.fn(),
  mockDeleteById: vi.fn(),
  mockGetActiveTransaction: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findById: mockFindById,
  findMany: mockFindMany,
  findOne: mockFindOne,
  count: mockCount,
  updateById: mockUpdateById,
  deleteById: mockDeleteById,
  getActiveTransaction: mockGetActiveTransaction,
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((key: string) => key),
}))

vi.mock('@molecule/api-logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { commentCount } from '../handlers/count.js'
import { create } from '../handlers/create.js'
import { del } from '../handlers/del.js'
import { list } from '../handlers/list.js'
import { read } from '../handlers/read.js'
import { replies } from '../handlers/replies.js'
import { update } from '../handlers/update.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockReq(overrides: Record<string, unknown> = {}): any {
  return {
    params: {},
    body: {},
    query: {},
    ...overrides,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockRes(overrides: Record<string, unknown> = {}): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn(),
    locals: { session: { userId: 'user-1' } },
    ...overrides,
  }
  return res
}

describe('@molecule/api-resource-comment handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The create handler's service call numbers the comment: no transaction,
    // no existing number, no previous number row (so the first number is 1).
    mockGetActiveTransaction.mockReturnValue(undefined)
    mockFindOne.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([])
  })

  describe('create', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Hello' },
      })
      const res = mockRes({ locals: {} })

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 400 when resourceType is missing', async () => {
      const req = mockReq({
        params: { resourceId: 'p1' },
        body: { body: 'Hello' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return 400 when body is empty', async () => {
      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: '' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should create a top-level comment', async () => {
      const comment = {
        id: 'c1',
        resourceType: 'post',
        resourceId: 'p1',
        userId: 'user-1',
        parentId: null,
        body: 'Great post!',
      }
      mockCreate.mockResolvedValue({ data: comment })

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Great post!' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
      // The POST response carries the sequential number the client addresses
      // this comment by — a numbered API never has to render a fallback id.
      expect(res.json).toHaveBeenCalledWith({ ...comment, number: 1 })
      expect(mockCreate).toHaveBeenCalledWith(
        'comments',
        expect.objectContaining({
          resourceType: 'post',
          resourceId: 'p1',
          userId: 'user-1',
          parentId: null,
          body: 'Great post!',
        }),
      )
    })

    it('should create a threaded reply', async () => {
      const parentUuid = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'
      const reply = {
        id: 'c2',
        resourceType: 'post',
        resourceId: 'p1',
        userId: 'user-1',
        parentId: parentUuid,
        body: 'Thanks!',
      }
      mockFindById.mockResolvedValue({
        id: parentUuid,
        resourceType: 'post',
        resourceId: 'p1',
      })
      mockCreate.mockResolvedValue({ data: reply })

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Thanks!', parentId: parentUuid },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
      expect(mockCreate).toHaveBeenCalledWith(
        'comments',
        expect.objectContaining({ parentId: parentUuid }),
      )
    })

    it('should return 400 when parentId belongs to a different resource', async () => {
      const parentUuid = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'
      mockFindById.mockResolvedValue({
        id: parentUuid,
        resourceType: 'post',
        resourceId: 'other-post',
      })
      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Cross reply', parentId: parentUuid },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('strips invalid authorName before validation for authenticated callers (L1)', async () => {
      const comment = {
        id: 'c1',
        resourceType: 'post',
        resourceId: 'p1',
        userId: 'user-1',
        parentId: null,
        body: 'Valid comment',
      }
      mockCreate.mockResolvedValue({ data: comment })
      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Valid comment', authorName: '   ' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
    })

    it('should return 400 when parentId is not a UUID', async () => {
      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Hello', parentId: 'not-a-uuid' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return 500 on database error', async () => {
      mockCreate.mockRejectedValue(new Error('DB error'))

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        body: { body: 'Hello' },
      })
      const res = mockRes()

      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('list', () => {
    it('should return 400 when resource params missing', async () => {
      const req = mockReq({ params: {} })
      const res = mockRes()

      await list(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return paginated top-level comments', async () => {
      const comments = [{ id: 'c1', body: 'Hello' }]
      mockFindMany.mockResolvedValue(comments)
      mockCount.mockResolvedValue(1)

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        query: { limit: '10', offset: '0' },
      })
      const res = mockRes()

      await list(req, res)

      expect(res.json).toHaveBeenCalledWith({
        data: comments,
        total: 1,
        limit: 10,
        offset: 0,
      })
    })

    it('clamps the limit query into 1..500 (uncapped limit is a table-dump primitive)', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        query: { limit: '999999999', offset: '0' },
      })
      const res = mockRes()

      await list(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 500, offset: 0 })
    })
  })

  describe('read', () => {
    it('should return 400 when commentId missing', async () => {
      const req = mockReq({ params: {} })
      const res = mockRes()

      await read(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return 404 when comment not found', async () => {
      mockFindById.mockResolvedValue(null)

      const req = mockReq({ params: { commentId: 'c-missing' } })
      const res = mockRes()

      await read(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })

    it('should return comment by ID', async () => {
      const comment = { id: 'c1', body: 'Hello' }
      mockFindById.mockResolvedValue(comment)

      const req = mockReq({ params: { commentId: 'c1' } })
      const res = mockRes()

      await read(req, res)

      expect(res.json).toHaveBeenCalledWith(comment)
    })
  })

  describe('update', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq({ params: { commentId: 'c1' }, body: { body: 'Updated' } })
      const res = mockRes({ locals: {} })

      await update(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 400 when body is invalid', async () => {
      const req = mockReq({ params: { commentId: 'c1' }, body: { body: '' } })
      const res = mockRes()

      await update(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return 404 when comment not found or not owned', async () => {
      mockFindById.mockResolvedValue(null)

      const req = mockReq({ params: { commentId: 'c1' }, body: { body: 'Updated' } })
      const res = mockRes()

      await update(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })

    it('should update owned comment', async () => {
      const existing = { id: 'c1', userId: 'user-1', body: 'Old' }
      const updated = { ...existing, body: 'Updated', editedAt: expect.any(String) }
      mockFindById.mockResolvedValue(existing)
      mockUpdateById.mockResolvedValue({ data: updated })

      const req = mockReq({ params: { commentId: 'c1' }, body: { body: 'Updated' } })
      const res = mockRes()

      await update(req, res)

      expect(res.json).toHaveBeenCalledWith(updated)
      expect(mockUpdateById).toHaveBeenCalledWith(
        'comments',
        'c1',
        expect.objectContaining({ body: 'Updated' }),
      )
    })

    it("should not update another user's comment", async () => {
      const existing = { id: 'c1', userId: 'other-user', body: 'Old' }
      mockFindById.mockResolvedValue(existing)

      const req = mockReq({ params: { commentId: 'c1' }, body: { body: 'Updated' } })
      const res = mockRes()

      await update(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
      expect(mockUpdateById).not.toHaveBeenCalled()
    })
  })

  describe('del', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq({ params: { commentId: 'c1' } })
      const res = mockRes({ locals: {} })

      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 404 when comment not found', async () => {
      mockFindById.mockResolvedValue(null)

      const req = mockReq({ params: { commentId: 'c-missing' } })
      const res = mockRes()

      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })

    it('should delete owned comment and return 204', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'user-1' })
      mockDeleteById.mockResolvedValue({ affected: 1 })

      const req = mockReq({ params: { commentId: 'c1' } })
      const res = mockRes()

      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(204)
      expect(res.end).toHaveBeenCalled()
    })

    it("should not delete another user's comment", async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'other-user' })

      const req = mockReq({ params: { commentId: 'c1' } })
      const res = mockRes()

      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
      expect(mockDeleteById).not.toHaveBeenCalled()
    })
  })

  describe('replies', () => {
    it('should return 400 when commentId missing', async () => {
      const req = mockReq({ params: {} })
      const res = mockRes()

      await replies(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return paginated replies', async () => {
      const replyComments = [{ id: 'r1', parentId: 'c1', body: 'Reply' }]
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'post', resourceId: 'p1' })
      mockFindMany.mockResolvedValue(replyComments)
      mockCount.mockResolvedValue(1)

      const req = mockReq({
        params: { commentId: 'c1' },
        query: {},
      })
      const res = mockRes()

      await replies(req, res)

      expect(res.json).toHaveBeenCalledWith({
        data: replyComments,
        total: 1,
        limit: 20,
        offset: 0,
      })
    })

    it('clamps the limit query into 1..500 (uncapped limit is a table-dump primitive)', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'post', resourceId: 'p1' })
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const req = mockReq({
        params: { commentId: 'c1' },
        query: { limit: '999999999', offset: '0' },
      })
      const res = mockRes()

      await replies(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 500, offset: 0 })
    })

    it('clamps negative offset to 0 on list and replies', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'post', resourceId: 'p1' })
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const listRes = mockRes()
      await list(
        mockReq({
          params: { resourceType: 'post', resourceId: 'p1' },
          query: { limit: '10', offset: '-25' },
        }),
        listRes,
      )
      expect(listRes.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 10, offset: 0 })

      const repliesRes = mockRes()
      await replies(
        mockReq({
          params: { commentId: 'c1' },
          query: { limit: '10', offset: '-5' },
        }),
        repliesRes,
      )
      expect(repliesRes.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 10, offset: 0 })
    })
  })

  describe('commentCount', () => {
    it('should return 400 when resource params missing', async () => {
      const req = mockReq({ params: {} })
      const res = mockRes()

      await commentCount(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return comment count', async () => {
      mockCount.mockResolvedValue(5)

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
      })
      const res = mockRes()

      await commentCount(req, res)

      expect(res.json).toHaveBeenCalledWith({ count: 5 })
    })

    it('fails closed for unregistered resource types once any policy is registered', async () => {
      const { registerResourceAccessPolicy, clearResourceAccessPolicies } =
        await import('../authorizers/index.js')
      registerResourceAccessPolicy('article', async () => true)
      try {
        const res = mockRes({ locals: { session: { userId: 'u1' } } })
        await create(
          mockReq({
            params: { resourceType: 'unknown-type', resourceId: 'x1' },
            body: { body: 'sneaky' },
          }),
          res,
        )
        expect(res.status).toHaveBeenCalledWith(404)

        const listRes = mockRes()
        await list(mockReq({ params: { resourceType: 'unknown-type', resourceId: 'x1' } }), listRes)
        expect(listRes.status).toHaveBeenCalledWith(404)
      } finally {
        clearResourceAccessPolicies()
      }
    })
  })
})
