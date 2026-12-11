const { mockCreate, mockFindById, mockFindMany, mockCount, mockUpdateMany } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockFindById: vi.fn(),
  mockFindMany: vi.fn(),
  mockCount: vi.fn(),
  mockUpdateMany: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findById: mockFindById,
  findMany: mockFindMany,
  count: mockCount,
  updateMany: mockUpdateMany,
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

import { feed } from '../handlers/feed.js'
import { log } from '../handlers/logActivity.js'
import { seen } from '../handlers/markSeen.js'
import { timeline } from '../handlers/timeline.js'
import { unseen } from '../handlers/unseen.js'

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

describe('@molecule/api-resource-activity-feed handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('log', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq({
        body: { actorId: 'user-1', action: 'created', resourceType: 'post', resourceId: 'p1' },
      })
      const res = mockRes({ locals: {} })

      await log(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 400 when validation fails', async () => {
      const req = mockReq({ body: {} })
      const res = mockRes()

      await log(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should create an activity', async () => {
      const activity = {
        id: 'a1',
        actorId: 'user-1',
        action: 'created',
        resourceType: 'post',
        resourceId: 'p1',
        metadata: null,
      }
      mockCreate.mockResolvedValue({ data: activity })

      const req = mockReq({
        body: { action: 'created', resourceType: 'post', resourceId: 'p1' },
      })
      const res = mockRes()

      await log(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json).toHaveBeenCalledWith(activity)
    })

    it('should ignore a client-supplied actorId and use the session user (no impersonation)', async () => {
      mockCreate.mockResolvedValue({ data: { id: 'a1', actorId: 'user-1' } })

      // The attacker forges actorId in the body to impersonate 'victim-user',
      // but the session belongs to 'user-1'.
      const req = mockReq({
        body: {
          actorId: 'victim-user',
          action: 'created',
          resourceType: 'post',
          resourceId: 'p1',
        },
      })
      const res = mockRes({ locals: { session: { userId: 'user-1' } } })

      await log(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
      // The persisted row's actorId is the session user, never the forged body value.
      expect(mockCreate).toHaveBeenCalledWith(
        'activities',
        expect.objectContaining({ actorId: 'user-1' }),
      )
      expect(mockCreate).not.toHaveBeenCalledWith(
        'activities',
        expect.objectContaining({ actorId: 'victim-user' }),
      )
    })

    it('should return 500 on database error', async () => {
      mockCreate.mockRejectedValue(new Error('DB error'))

      const req = mockReq({
        body: { actorId: 'user-1', action: 'created', resourceType: 'post', resourceId: 'p1' },
      })
      const res = mockRes()

      await log(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('feed', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq()
      const res = mockRes({ locals: {} })

      await feed(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return paginated activities', async () => {
      const activities = [{ id: 'a1' }]
      mockFindMany.mockResolvedValue(activities)
      mockCount.mockResolvedValue(1)

      const req = mockReq({ query: { limit: '10', offset: '0' } })
      const res = mockRes()

      await feed(req, res)

      expect(res.json).toHaveBeenCalledWith({
        data: activities,
        total: 1,
        limit: 10,
        offset: 0,
      })
    })

    it('should pass filter params to service', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const req = mockReq({ query: { resourceType: 'post', action: 'created' } })
      const res = mockRes()

      await feed(req, res)

      expect(mockFindMany).toHaveBeenCalledWith(
        'activities',
        expect.objectContaining({
          where: expect.arrayContaining([
            { field: 'resourceType', operator: '=', value: 'post' },
            { field: 'action', operator: '=', value: 'created' },
          ]),
        }),
      )
    })

    it('clamps the limit query into 1..500 (uncapped limit is a table-dump primitive)', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(0)

      const req = mockReq({ query: { limit: '999999999', offset: '0' } })
      const res = mockRes()

      await feed(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 500, offset: 0 })
    })

    it('should return 500 on error', async () => {
      mockFindMany.mockRejectedValue(new Error('DB error'))

      const req = mockReq({ query: {} })
      const res = mockRes()

      await feed(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('timeline', () => {
    it('should return 401 when no session (no anonymous activity-log read) [M6-1]', async () => {
      const req = mockReq({ params: { resourceType: 'project', resourceId: 'p1' } })
      const res = mockRes({ locals: {} })

      await timeline(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 400 when params missing', async () => {
      const req = mockReq({ params: {} })
      const res = mockRes()

      await timeline(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return paginated timeline for a resource', async () => {
      const activities = [{ id: 'a1' }]
      mockFindMany.mockResolvedValue(activities)
      mockCount.mockResolvedValue(1)

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        query: { limit: '10', offset: '0' },
      })
      const res = mockRes()

      await timeline(req, res)

      expect(res.json).toHaveBeenCalledWith({
        data: activities,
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

      await timeline(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 500, offset: 0 })
    })

    it('should return 500 on error', async () => {
      mockFindMany.mockRejectedValue(new Error('DB error'))

      const req = mockReq({
        params: { resourceType: 'post', resourceId: 'p1' },
        query: {},
      })
      const res = mockRes()

      await timeline(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('unseen', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq()
      const res = mockRes({ locals: {} })

      await unseen(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return unseen count', async () => {
      mockFindMany.mockResolvedValue([])
      mockCount.mockResolvedValue(5)

      const req = mockReq()
      const res = mockRes()

      await unseen(req, res)

      expect(res.json).toHaveBeenCalledWith({ count: 5 })
    })

    it('should return 500 on error', async () => {
      mockFindMany.mockRejectedValue(new Error('DB error'))

      const req = mockReq()
      const res = mockRes()

      await unseen(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('seen', () => {
    it('should return 401 when no session', async () => {
      const req = mockReq({ body: { upToId: 'a5' } })
      const res = mockRes({ locals: {} })

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('should return 400 when upToId missing', async () => {
      const req = mockReq({ body: {} })
      const res = mockRes()

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should return 400 when upToId is empty', async () => {
      const req = mockReq({ body: { upToId: '' } })
      const res = mockRes()

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('should mark activities as seen', async () => {
      mockFindMany.mockResolvedValue([])
      mockCreate.mockResolvedValue({ data: {} })

      const req = mockReq({ body: { upToId: 'a5' } })
      const res = mockRes()

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(204)
      expect(res.end).toHaveBeenCalled()
    })

    it('should return 400 when Postgres rejects a non-UUID upToId with 22P02', async () => {
      mockFindMany.mockResolvedValue([])
      mockCreate.mockRejectedValue(
        Object.assign(new Error('invalid input syntax for type uuid: "bad"'), { code: '22P02' }),
      )

      const req = mockReq({ body: { upToId: 'bad' } })
      const res = mockRes()

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ errorKey: 'activityFeed.error.validationFailed' }),
      )
    })

    it('should return 500 on error', async () => {
      mockFindMany.mockRejectedValue(new Error('DB error'))

      const req = mockReq({ body: { upToId: 'a5' } })
      const res = mockRes()

      await seen(req, res)

      expect(res.status).toHaveBeenCalledWith(500)
    })
  })
})
