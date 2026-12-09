const {
  mockCreate,
  mockFindById,
  mockFindOne,
  mockFindMany,
  mockCount,
  mockDeleteMany,
  mockUpdateById,
  mockUpdateMany,
} = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockFindById: vi.fn(),
  mockFindOne: vi.fn(),
  mockFindMany: vi.fn(),
  mockCount: vi.fn(),
  mockDeleteMany: vi.fn(),
  mockUpdateById: vi.fn(),
  mockUpdateMany: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findById: mockFindById,
  findOne: mockFindOne,
  findMany: mockFindMany,
  count: mockCount,
  deleteMany: mockDeleteMany,
  updateById: mockUpdateById,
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

import { create } from '../handlers/create.js'
import { del } from '../handlers/del.js'
import { accept, invite } from '../handlers/invites.js'
import { list } from '../handlers/list.js'
import { listAll, remove, updateRole } from '../handlers/members.js'
import { read } from '../handlers/read.js'
import { update } from '../handlers/update.js'
import { requestHandlerMap } from '../requestHandlerMap.js'
import { routes } from '../routes.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockReq(overrides: Record<string, unknown> = {}): any {
  return { params: {}, body: {}, query: {}, ...overrides }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockRes(overrides: Record<string, unknown> = {}): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn(),
    setHeader: vi.fn(),
    locals: { session: { userId: 'u1' } },
    ...overrides,
  }
  return res
}

describe('@molecule/api-resource-workspace handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('create', () => {
    it('returns 401 without a session', async () => {
      const req = mockReq({ body: { name: 'Acme' } })
      const res = mockRes({ locals: {} })
      await create(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns 400 with invalid body', async () => {
      const req = mockReq({ body: {} })
      const res = mockRes()
      await create(req, res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('returns 201 with workspace on success', async () => {
      mockCreate
        .mockResolvedValueOnce({ data: { id: 'w1', ownerId: 'u1', name: 'Acme', slug: 'acme' } })
        .mockResolvedValueOnce({ data: { workspaceId: 'w1', userId: 'u1', role: 'owner' } })

      const req = mockReq({ body: { name: 'Acme' } })
      const res = mockRes()
      await create(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
    })
  })

  describe('list', () => {
    it('returns 401 without a session', async () => {
      const req = mockReq()
      const res = mockRes({ locals: {} })
      await list(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns paginated workspaces', async () => {
      mockFindMany
        .mockResolvedValueOnce([{ workspaceId: 'w1' }]) // memberships
        .mockResolvedValueOnce([{ id: 'w1' }]) // workspaces
      mockCount.mockResolvedValueOnce(1)

      const req = mockReq({ query: { limit: '5' } })
      const res = mockRes()
      await list(req, res)

      expect(res.json).toHaveBeenCalledWith({
        data: [{ id: 'w1' }],
        total: 1,
        limit: 5,
        offset: 0,
      })
    })

    it('clamps the limit query into 1..500 (uncapped limit is a table-dump primitive)', async () => {
      mockFindMany.mockResolvedValue([]) // memberships + workspaces
      mockCount.mockResolvedValue(0)

      const req = mockReq({ query: { limit: '999999999', offset: '0' } })
      const res = mockRes()
      await list(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, limit: 500, offset: 0 })
    })
  })

  describe('read', () => {
    it('returns 403 when caller is not a member', async () => {
      mockFindOne.mockResolvedValueOnce(null) // assertMember -> no membership

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await read(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('returns the workspace when caller is a member', async () => {
      mockFindOne
        .mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
        .mockResolvedValueOnce({ id: 'w1', deletedAt: null })

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await read(req, res)

      expect(res.json).toHaveBeenCalledWith({ id: 'w1', deletedAt: null })
    })

    it('returns 404 when workspace is soft-deleted', async () => {
      mockFindOne
        .mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
        .mockResolvedValueOnce({ id: 'w1', deletedAt: new Date().toISOString() })

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await read(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })
  })

  describe('update', () => {
    it('returns 403 when caller is only a member', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })

      const req = mockReq({ params: { id: 'w1' }, body: { name: 'Renamed' } })
      const res = mockRes()
      await update(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('updates when caller is admin', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })
      mockUpdateById.mockResolvedValueOnce({ data: { id: 'w1', name: 'Renamed' } })

      const req = mockReq({ params: { id: 'w1' }, body: { name: 'Renamed' } })
      const res = mockRes()
      await update(req, res)

      expect(res.json).toHaveBeenCalledWith({ id: 'w1', name: 'Renamed' })
    })
  })

  describe('del', () => {
    it('returns 403 when caller is admin (not owner)', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('soft-deletes when caller is owner', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      mockUpdateById.mockResolvedValueOnce({ data: {} })
      mockDeleteMany.mockResolvedValue({ affected: 0 })

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await del(req, res)

      expect(res.status).toHaveBeenCalledWith(204)
    })
  })

  describe('invite', () => {
    it('returns 403 when caller is only a member (role escalation guard)', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })

      const req = mockReq({ params: { id: 'w1' }, body: { email: 'a@b.com', role: 'admin' } })
      const res = mockRes()
      await invite(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('returns 400 with invalid email', async () => {
      const req = mockReq({ params: { id: 'w1' }, body: { email: 'not-an-email' } })
      const res = mockRes()
      await invite(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('creates an invite when caller is admin', async () => {
      mockFindOne
        .mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })
        .mockResolvedValueOnce(null) // no existing pending invite
      mockCreate.mockResolvedValueOnce({
        data: { id: 'i1', workspaceId: 'w1', email: 'a@b.com', role: 'member', token: 'tok' },
      })

      const req = mockReq({ params: { id: 'w1' }, body: { email: 'a@b.com' } })
      const res = mockRes()
      await invite(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
    })

    it('returns 403 when an admin invites with the owner role (escalation)', async () => {
      // caller resolves as admin; no further DB calls should run.
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })

      const req = mockReq({ params: { id: 'w1' }, body: { email: 'a@b.com', role: 'owner' } })
      const res = mockRes()
      await invite(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('lets an owner invite with the owner role', async () => {
      mockFindOne
        .mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
        .mockResolvedValueOnce(null) // no existing pending invite
      mockCreate.mockResolvedValueOnce({
        data: { id: 'i9', workspaceId: 'w1', email: 'a@b.com', role: 'owner', token: 'tok' },
      })

      const req = mockReq({ params: { id: 'w1' }, body: { email: 'a@b.com', role: 'owner' } })
      const res = mockRes()
      await invite(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
    })
  })

  describe('accept', () => {
    it('registers executable authorization and throttling middleware on invite routes', () => {
      expect(routes.find((route) => route.handler === 'accept')?.middlewares).toEqual([
        'authenticate',
        'rateLimitAcceptInvite',
      ])
      expect(routes.find((route) => route.handler === 'invite')?.middlewares).toEqual([
        'authenticate',
        'rateLimitCreateInvite',
      ])
      expect(requestHandlerMap.authenticate).toBeTypeOf('function')
      expect(requestHandlerMap.rateLimitAcceptInvite).toBeTypeOf('function')
      expect(requestHandlerMap.rateLimitCreateInvite).toBeTypeOf('function')
    })

    it('returns 401 without a session', async () => {
      const req = mockReq({ body: { token: 'tok' } })
      const res = mockRes({ locals: {} })
      await accept(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns 400 for missing token', async () => {
      const req = mockReq({ body: {} })
      const res = mockRes()
      await accept(req, res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('returns 400 for invalid/expired invite', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      const req = mockReq({ body: { token: 'tok' } })
      const res = mockRes()
      await accept(req, res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('does not consume an invite when another account presents the token', async () => {
      mockFindOne.mockResolvedValueOnce({
        id: 'i1',
        email: 'invitee@example.test',
        acceptedAt: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      mockFindById.mockResolvedValueOnce({ email: 'different-account@example.test' })
      const req = mockReq({ body: { token: 'tok', email: 'invitee@example.test' } })
      const res = mockRes()

      await accept(req, res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(mockFindById).toHaveBeenCalledExactlyOnceWith('users', 'u1')
      expect(mockUpdateMany).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })
  })

  describe('listAll members', () => {
    it('returns 403 for non-member', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await listAll(req, res)
      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('returns members for a member', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      mockFindMany.mockResolvedValueOnce([{ userId: 'u1', role: 'member' }])

      const req = mockReq({ params: { id: 'w1' } })
      const res = mockRes()
      await listAll(req, res)

      expect(res.json).toHaveBeenCalledWith({ data: [{ userId: 'u1', role: 'member' }] })
    })
  })

  describe('updateRole', () => {
    it('returns 409 on last-owner demotion attempt', async () => {
      // assertMember admin check
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      // service.updateMemberRole — looks up target member
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      // service queries owners count
      mockFindMany.mockResolvedValueOnce([{ userId: 'u1', role: 'owner' }])

      const req = mockReq({ params: { id: 'w1', userId: 'u1' }, body: { role: 'member' } })
      const res = mockRes()
      await updateRole(req, res)

      expect(res.status).toHaveBeenCalledWith(409)
    })

    it('returns 403 when an admin tries to assign the owner role (escalation)', async () => {
      // assertMember admin check resolves the caller as an admin.
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })

      const req = mockReq({ params: { id: 'w1', userId: 'u2' }, body: { role: 'owner' } })
      const res = mockRes()
      await updateRole(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
      // The escalation guard fires before the membership mutation runs.
      expect(mockDeleteMany).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('lets an owner assign the owner role', async () => {
      // caller = owner
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      // service.updateMemberRole target lookup (target is a plain member)
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u2', role: 'member' })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })
      mockCreate.mockResolvedValueOnce({ data: { workspaceId: 'w1', userId: 'u2', role: 'owner' } })

      const req = mockReq({ params: { id: 'w1', userId: 'u2' }, body: { role: 'owner' } })
      const res = mockRes()
      await updateRole(req, res)

      expect(res.json).toHaveBeenCalledWith({ workspaceId: 'w1', userId: 'u2', role: 'owner' })
    })

    it('lets an admin assign the admin role', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u2', role: 'member' })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })
      mockCreate.mockResolvedValueOnce({ data: { workspaceId: 'w1', userId: 'u2', role: 'admin' } })

      const req = mockReq({ params: { id: 'w1', userId: 'u2' }, body: { role: 'admin' } })
      const res = mockRes()
      await updateRole(req, res)

      expect(res.json).toHaveBeenCalledWith({ workspaceId: 'w1', userId: 'u2', role: 'admin' })
    })

    it('lets an admin assign the member role', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'admin' })
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u2', role: 'admin' })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })
      mockCreate.mockResolvedValueOnce({
        data: { workspaceId: 'w1', userId: 'u2', role: 'member' },
      })

      const req = mockReq({ params: { id: 'w1', userId: 'u2' }, body: { role: 'member' } })
      const res = mockRes()
      await updateRole(req, res)

      expect(res.json).toHaveBeenCalledWith({ workspaceId: 'w1', userId: 'u2', role: 'member' })
    })
  })

  describe('remove', () => {
    it('lets a member remove themselves', async () => {
      // assertMember (self -> minRole member)
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      // service.removeMember -> getMembership
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })

      const req = mockReq({ params: { id: 'w1', userId: 'u1' } })
      const res = mockRes()
      await remove(req, res)

      expect(res.status).toHaveBeenCalledWith(204)
    })

    it('refuses non-admin removing someone else', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })

      const req = mockReq({ params: { id: 'w1', userId: 'u2' } })
      const res = mockRes()
      await remove(req, res)

      expect(res.status).toHaveBeenCalledWith(403)
    })
  })
})
