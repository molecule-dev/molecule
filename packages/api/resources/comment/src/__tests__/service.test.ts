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

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CommentParentError } from '../authorizers/index.js'
import {
  createComment,
  deleteComment,
  getCommentById,
  getCommentCount,
  getCommentsByResource,
  getReplies,
  updateComment,
} from '../service.js'
import { COMMENT_LIMITS } from '../validation.js'

describe('@molecule/api-resource-comment service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // No active transaction, no existing number, no previous number row: the
    // first comment gets number 1.
    mockGetActiveTransaction.mockReturnValue(undefined)
    mockFindOne.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([])
  })

  describe('createComment', () => {
    it('creates a top-level comment WITH its sequential number', async () => {
      const comment = { id: 'c1', body: 'Hello', parentId: null }
      mockCreate.mockResolvedValue({ data: comment })

      const result = await createComment('post', 'p1', 'user-1', { body: 'Hello' })

      expect(mockCreate).toHaveBeenCalledWith('comments', {
        resourceType: 'post',
        resourceId: 'p1',
        userId: 'user-1',
        parentId: null,
        body: 'Hello',
        editedAt: null,
      })
      expect(mockCreate).toHaveBeenCalledWith('comment_numbers', { number: 1, commentId: 'c1' })
      expect(result).toEqual({ ...comment, number: 1 })
    })

    it('creates a reply with parentId, numbered like any other comment', async () => {
      const reply = { id: 'c2', body: 'Reply', parentId: 'c1' }
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'post', resourceId: 'p1' })
      mockCreate.mockResolvedValue({ data: reply })

      const result = await createComment('post', 'p1', 'user-1', {
        body: 'Reply',
        parentId: 'c1',
      })

      expect(mockCreate).toHaveBeenCalledWith(
        'comments',
        expect.objectContaining({ parentId: 'c1' }),
      )
      expect(result).toEqual({ ...reply, number: 1 })
    })

    it('rejects a reply when parentId is missing or belongs to another resource (H1)', async () => {
      mockFindById.mockResolvedValueOnce(null)
      await expect(
        createComment('post', 'p1', 'user-1', { body: 'Orphan', parentId: 'missing' }),
      ).rejects.toBeInstanceOf(CommentParentError)

      mockFindById.mockResolvedValueOnce({ id: 'c1', resourceType: 'post', resourceId: 'other' })
      await expect(
        createComment('post', 'p1', 'user-1', { body: 'Cross id', parentId: 'c1' }),
      ).rejects.toBeInstanceOf(CommentParentError)

      mockFindById.mockResolvedValueOnce({ id: 'c1', resourceType: 'article', resourceId: 'p1' })
      await expect(
        createComment('post', 'p1', 'user-1', { body: 'Cross type', parentId: 'c1' }),
      ).rejects.toBeInstanceOf(CommentParentError)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('removes the comment it just wrote when numbering fails', async () => {
      mockCreate.mockResolvedValue({ data: { id: 'c1', body: 'Hello', parentId: null } })
      mockFindOne.mockRejectedValue(new Error('no such table: comment_numbers'))
      mockDeleteById.mockResolvedValue({ affected: 1 })

      await expect(createComment('post', 'p1', 'user-1', { body: 'Hello' })).rejects.toThrow(
        'Could not number comment c1',
      )
      expect(mockDeleteById).toHaveBeenCalledWith('comments', 'c1')
    })
  })

  describe('getCommentsByResource', () => {
    it('should return paginated top-level comments', async () => {
      const comments = [{ id: 'c1' }]
      mockFindMany.mockResolvedValue(comments)
      mockCount.mockResolvedValue(1)

      const result = await getCommentsByResource('post', 'p1', { limit: 10, offset: 0 })

      expect(result).toEqual({ data: comments, total: 1, limit: 10, offset: 0 })
      expect(mockFindMany).toHaveBeenCalledWith('comments', {
        where: [
          { field: 'resourceType', operator: '=', value: 'post' },
          { field: 'resourceId', operator: '=', value: 'p1' },
          { field: 'parentId', operator: 'is_null' },
        ],
        orderBy: [{ field: 'createdAt', direction: 'desc' }],
        limit: 10,
        offset: 0,
      })
    })

    it('should default to limit=20, offset=0', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const result = await getCommentsByResource('post', 'p1')

      expect(result.limit).toBe(20)
      expect(result.offset).toBe(0)
    })
  })

  describe('getCommentById', () => {
    it('should return comment when found', async () => {
      const comment = { id: 'c1' }
      mockFindById.mockResolvedValue(comment)

      expect(await getCommentById('c1')).toEqual(comment)
    })

    it('moves updatedAt past a stored time that is ahead of the clock', async () => {
      const ahead = new Date(Date.now() + 60_000).toISOString()
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'user-1', updatedAt: ahead })
      mockUpdateById.mockResolvedValue({ data: { id: 'c1' } })

      await updateComment('c1', 'user-1', { body: 'Updated' })

      const patch = mockUpdateById.mock.calls.at(-1)?.[2] as { updatedAt: string }
      expect(Date.parse(patch.updatedAt)).toBe(Date.parse(ahead) + 1)
    })

    it('should return null when not found', async () => {
      mockFindById.mockResolvedValue(null)

      expect(await getCommentById('missing')).toBeNull()
    })
  })

  describe('updateComment', () => {
    it('should update owned comment', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'user-1' })
      mockUpdateById.mockResolvedValue({ data: { id: 'c1', body: 'Updated' } })

      const result = await updateComment('c1', 'user-1', { body: 'Updated' })

      expect(result).toEqual({ id: 'c1', body: 'Updated' })
      expect(mockUpdateById).toHaveBeenCalledWith(
        'comments',
        'c1',
        expect.objectContaining({ body: 'Updated' }),
      )
    })

    it('should return null when not found', async () => {
      mockFindById.mockResolvedValue(null)

      expect(await updateComment('missing', 'user-1', { body: 'Updated' })).toBeNull()
    })

    it('should return null when not owned by user', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'other-user' })

      expect(await updateComment('c1', 'user-1', { body: 'Updated' })).toBeNull()
      expect(mockUpdateById).not.toHaveBeenCalled()
    })

    it('rejects blank or oversized update bodies (M9)', async () => {
      await expect(updateComment('c1', 'user-1', { body: '   ' })).rejects.toThrow(
        /Comment body is required/,
      )
      await expect(
        updateComment('c1', 'user-1', { body: 'x'.repeat(COMMENT_LIMITS.bodyMax + 1) }),
      ).rejects.toThrow(/at most/)
      expect(mockUpdateById).not.toHaveBeenCalled()
    })
  })

  describe('deleteComment', () => {
    it('should delete owned comment', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'user-1' })
      mockDeleteById.mockResolvedValue({ affected: 1 })

      expect(await deleteComment('c1', 'user-1')).toBe(true)
      expect(mockDeleteById).toHaveBeenCalledWith('comments', 'c1')
    })

    it('should return false when not found', async () => {
      mockFindById.mockResolvedValue(null)

      expect(await deleteComment('missing', 'user-1')).toBe(false)
    })

    it('should return false when not owned', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', userId: 'other-user' })

      expect(await deleteComment('c1', 'user-1')).toBe(false)
      expect(mockDeleteById).not.toHaveBeenCalled()
    })
  })

  describe('getReplies', () => {
    it('should return paginated replies scoped to the parent resource', async () => {
      const replyComments = [{ id: 'r1' }]
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'post', resourceId: 'p1' })
      mockFindMany.mockResolvedValue(replyComments)
      mockCount.mockResolvedValue(1)

      const result = await getReplies('c1', { limit: 5, offset: 0 })

      expect(result).toEqual({ data: replyComments, total: 1, limit: 5, offset: 0 })
      expect(mockFindMany).toHaveBeenCalledWith('comments', {
        where: [
          { field: 'parentId', operator: '=', value: 'c1' },
          { field: 'resourceType', operator: '=', value: 'post' },
          { field: 'resourceId', operator: '=', value: 'p1' },
        ],
        orderBy: [{ field: 'createdAt', direction: 'asc' }],
        limit: 5,
        offset: 0,
      })
    })

    it('supports explicit order direction on getCommentsByResource and getReplies', async () => {
      mockFindById.mockResolvedValue({ id: 'c1', resourceType: 'article', resourceId: 'a1' })
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      await getCommentsByResource('article', 'a1', { limit: 10, offset: 0, order: 'asc' })
      expect(mockFindMany).toHaveBeenLastCalledWith('comments', {
        where: [
          { field: 'resourceType', operator: '=', value: 'article' },
          { field: 'resourceId', operator: '=', value: 'a1' },
          { field: 'parentId', operator: 'is_null' },
        ],
        orderBy: [{ field: 'createdAt', direction: 'asc' }],
        limit: 10,
        offset: 0,
      })

      await getReplies('c1', { limit: 10, offset: 0, order: 'desc' })
      expect(mockFindMany).toHaveBeenLastCalledWith('comments', {
        where: [
          { field: 'parentId', operator: '=', value: 'c1' },
          { field: 'resourceType', operator: '=', value: 'article' },
          { field: 'resourceId', operator: '=', value: 'a1' },
        ],
        orderBy: [{ field: 'createdAt', direction: 'desc' }],
        limit: 10,
        offset: 0,
      })
    })
  })

  describe('getCommentCount', () => {
    it('should return total comments for a resource', async () => {
      mockCount.mockResolvedValue(42)

      expect(await getCommentCount('post', 'p1')).toBe(42)
      expect(mockCount).toHaveBeenCalledWith('comments', [
        { field: 'resourceType', operator: '=', value: 'post' },
        { field: 'resourceId', operator: '=', value: 'p1' },
      ])
    })
  })

  describe('guest comments and body trimming', () => {
    it('supports guest comments with required authorName and rejects blank bodies', async () => {
      const guestComment = {
        id: 'cg1',
        resourceType: 'article',
        resourceId: 'a1',
        userId: null,
        authorName: 'Reader',
        parentId: null,
        body: 'Great article',
        editedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      mockCreate.mockResolvedValue({ data: guestComment })
      mockCreate.mockResolvedValueOnce({ data: guestComment })
      mockCreate.mockResolvedValueOnce({ data: { number: 1, commentId: 'cg1' } })

      const created = await createComment('article', 'a1', null, {
        body: '  Great article  ',
        authorName: '  Reader  ',
      })
      expect(created.userId).toBeNull()
      expect(created.authorName).toBe('Reader')
      expect(mockCreate).toHaveBeenNthCalledWith(1, 'comments', {
        resourceType: 'article',
        resourceId: 'a1',
        userId: null,
        authorName: 'Reader',
        parentId: null,
        body: 'Great article',
        editedAt: null,
      })

      await expect(createComment('article', 'a1', null, { body: 'Hi' })).rejects.toThrow(
        /Author name is required/,
      )
      await expect(createComment('article', 'a1', 'u1', { body: '   ' })).rejects.toThrow(
        /Comment body is required/,
      )
    })

    it('ignores authorName for authenticated users to prevent spoofing', async () => {
      const authed = {
        id: 'ca1',
        resourceType: 'article',
        resourceId: 'a1',
        userId: 'u1',
        parentId: null,
        body: 'Signed in',
        editedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      mockCreate.mockResolvedValueOnce({ data: authed })
      mockCreate.mockResolvedValueOnce({ data: { number: 2, commentId: 'ca1' } })

      await createComment('article', 'a1', 'u1', {
        body: 'Signed in',
        authorName: 'Imposter',
      })
      expect(mockCreate).toHaveBeenNthCalledWith(1, 'comments', {
        resourceType: 'article',
        resourceId: 'a1',
        userId: 'u1',
        parentId: null,
        body: 'Signed in',
        editedAt: null,
      })
    })
  })
})
