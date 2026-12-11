const {
  mockCreate,
  mockFindById,
  mockFindOne,
  mockFindMany,
  mockGetPool,
  mockHasPool,
  mockCount,
  mockDeleteMany,
  mockUpdateById,
  mockUpdateMany,
  mockWithTransaction,
} = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockFindById: vi.fn(),
  mockFindOne: vi.fn(),
  mockFindMany: vi.fn(),
  mockGetPool: vi.fn(),
  mockHasPool: vi.fn(),
  mockCount: vi.fn(),
  mockDeleteMany: vi.fn(),
  mockUpdateById: vi.fn(),
  mockUpdateMany: vi.fn(),
  mockWithTransaction: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findById: mockFindById,
  findOne: mockFindOne,
  findMany: mockFindMany,
  getPool: mockGetPool,
  hasPool: mockHasPool,
  count: mockCount,
  deleteMany: mockDeleteMany,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
  withTransaction: mockWithTransaction,
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  acceptInvite,
  assertMember,
  createWorkspace,
  generateInviteToken,
  getPendingInvite,
  inviteMember,
  removeMember,
  roleAtLeast,
  slugify,
  updateMemberRole,
} from '../service.js'

describe('@molecule/api-resource-workspace service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockHasPool.mockReturnValue(false)
    mockGetPool.mockReturnValue({ transaction: vi.fn() })
    mockWithTransaction.mockImplementation((work: () => Promise<unknown>) => work())
  })

  describe('slugify', () => {
    it('lowercases, trims, replaces non-alphanumeric runs with single hyphens', () => {
      expect(slugify('My Cool Workspace!')).toBe('my-cool-workspace')
      expect(slugify('  Hello — World  ')).toBe('hello-world')
      expect(slugify('A_B_C')).toBe('a-b-c')
    })

    it('truncates output to 255 chars', () => {
      const long = 'a'.repeat(400)
      expect(slugify(long).length).toBe(255)
    })
  })

  describe('roleAtLeast', () => {
    it('respects member < admin < owner ordering', () => {
      expect(roleAtLeast('owner', 'admin')).toBe(true)
      expect(roleAtLeast('admin', 'admin')).toBe(true)
      expect(roleAtLeast('member', 'admin')).toBe(false)
      expect(roleAtLeast('admin', 'owner')).toBe(false)
      expect(roleAtLeast('owner', 'owner')).toBe(true)
      expect(roleAtLeast('member', 'member')).toBe(true)
    })
  })

  describe('createWorkspace', () => {
    it('gives a second workspace with the same name the next free slug', async () => {
      // workspaces.slug is UNIQUE: this create used to hit the constraint.
      mockFindOne.mockResolvedValueOnce({ id: 'w0', slug: 'acme' }).mockResolvedValueOnce(null)
      mockCreate
        .mockResolvedValueOnce({ data: { id: 'w2', ownerId: 'u1', name: 'Acme', slug: 'acme-2' } })
        .mockResolvedValueOnce({ data: { workspaceId: 'w2', userId: 'u1', role: 'owner' } })

      await createWorkspace('u1', { name: 'Acme' })

      expect(mockCreate).toHaveBeenNthCalledWith(
        1,
        'workspaces',
        expect.objectContaining({ slug: 'acme-2' }),
      )
    })

    it('creates the workspace and an owner membership', async () => {
      const workspace = {
        id: 'w1',
        ownerId: 'u1',
        name: 'Acme',
        slug: 'acme',
      }
      mockCreate
        .mockResolvedValueOnce({ data: workspace })
        .mockResolvedValueOnce({ data: { workspaceId: 'w1', userId: 'u1', role: 'owner' } })

      const result = await createWorkspace('u1', { name: 'Acme' })

      expect(result).toEqual(workspace)
      expect(mockCreate).toHaveBeenNthCalledWith(1, 'workspaces', {
        ownerId: 'u1',
        name: 'Acme',
        slug: 'acme',
        deletedAt: null,
      })
      expect(mockCreate).toHaveBeenNthCalledWith(2, 'workspace_members', {
        workspaceId: 'w1',
        userId: 'u1',
        role: 'owner',
      })
    })

    it('uses the supplied slug when given', async () => {
      mockCreate
        .mockResolvedValueOnce({ data: { id: 'w1', slug: 'override' } })
        .mockResolvedValueOnce({ data: {} })
      await createWorkspace('u1', { name: 'Acme', slug: 'override' })
      expect(mockCreate.mock.calls[0][1]).toMatchObject({ slug: 'override' })
    })
  })

  describe('assertMember', () => {
    it('throws workspace.error.notAMember when no membership exists', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      await expect(assertMember('w1', 'u1')).rejects.toThrow('workspace.error.notAMember')
    })

    it('throws workspace.error.insufficientRole when role too low', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      await expect(assertMember('w1', 'u1', 'admin')).rejects.toThrow(
        'workspace.error.insufficientRole',
      )
    })

    it('passes and returns the membership when role meets minRole', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      await expect(assertMember('w1', 'u1', 'admin')).resolves.toMatchObject({ role: 'owner' })
    })

    it('defaults minRole to member and returns the membership', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      await expect(assertMember('w1', 'u1')).resolves.toMatchObject({ role: 'member' })
    })
  })

  describe('inviteMember', () => {
    it('returns existing pending invite when one is still valid', async () => {
      const existing = {
        id: 'i1',
        workspaceId: 'w1',
        email: 'a@b.com',
        role: 'member',
        token: 'tok',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        acceptedAt: null,
      }
      mockFindOne.mockResolvedValueOnce(existing)

      const result = await inviteMember('w1', 'a@b.com', 'admin')
      expect(result).toEqual(existing)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('creates a new invite when none exists', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      const created = {
        id: 'i2',
        workspaceId: 'w1',
        email: 'a@b.com',
        role: 'admin',
        token: 'newtok',
        expiresAt: 'soon',
        acceptedAt: null,
      }
      mockCreate.mockResolvedValueOnce({ data: created })

      const result = await inviteMember('w1', 'a@b.com', 'owner', 'admin')
      expect(result).toEqual(created)
      expect(mockCreate).toHaveBeenCalledWith(
        'workspace_invites',
        expect.objectContaining({
          workspaceId: 'w1',
          email: 'a@b.com',
          role: 'admin',
          acceptedAt: null,
        }),
      )
    })

    it('issues a new invite when the existing one is expired', async () => {
      mockFindOne.mockResolvedValueOnce({
        id: 'i1',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        acceptedAt: null,
      })
      mockCreate.mockResolvedValueOnce({ data: { id: 'i2' } })

      await inviteMember('w1', 'a@b.com', 'admin')
      expect(mockCreate).toHaveBeenCalled()
    })

    it('rejects an admin granting owner via invite (escalation guard)', async () => {
      await expect(inviteMember('w1', 'a@b.com', 'admin', 'owner')).rejects.toThrow(
        'workspace.error.cannotGrantHigherRole',
      )
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('falls back to default expiry when ttlMs is NaN or overflowing instead of throwing RangeError', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      mockCreate.mockResolvedValueOnce({ data: { id: 'i-nan' } })
      await inviteMember('w1', 'nan@b.com', 'admin', 'member', Number.NaN)
      expect(mockCreate).toHaveBeenCalledWith(
        'workspace_invites',
        expect.objectContaining({ expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }),
      )

      mockFindOne.mockResolvedValueOnce(null)
      mockCreate.mockResolvedValueOnce({ data: { id: 'i-big' } })
      await inviteMember('w1', 'big@b.com', 'admin', 'member', 1e16)
      expect(mockCreate).toHaveBeenLastCalledWith(
        'workspace_invites',
        expect.objectContaining({ expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }),
      )
    })

    it('allows an owner to invite an owner', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      mockCreate.mockResolvedValueOnce({ data: { id: 'i3', role: 'owner' } })
      const result = await inviteMember('w1', 'a@b.com', 'owner', 'owner')
      expect(result).toEqual({ id: 'i3', role: 'owner' })
    })

    it('allows an admin to invite an admin', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      mockCreate.mockResolvedValueOnce({ data: { id: 'i4', role: 'admin' } })
      const result = await inviteMember('w1', 'a@b.com', 'admin', 'admin')
      expect(result).toEqual({ id: 'i4', role: 'admin' })
    })
  })

  describe('generateInviteToken', () => {
    it('produces a 64-char hex string', () => {
      const tok = generateInviteToken()
      expect(tok).toMatch(/^[0-9a-f]{64}$/)
    })

    it('produces unique tokens', () => {
      const a = generateInviteToken()
      const b = generateInviteToken()
      expect(a).not.toBe(b)
    })
  })

  describe('getPendingInvite', () => {
    it('returns null for missing invite', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      expect(await getPendingInvite('tok')).toBeNull()
    })

    it('returns null for accepted invite', async () => {
      mockFindOne.mockResolvedValueOnce({
        token: 'tok',
        acceptedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      expect(await getPendingInvite('tok')).toBeNull()
    })

    it('returns null for expired invite', async () => {
      mockFindOne.mockResolvedValueOnce({
        token: 'tok',
        acceptedAt: null,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      })
      expect(await getPendingInvite('tok')).toBeNull()
    })

    it('returns the invite when pending and unexpired', async () => {
      const invite = {
        token: 'tok',
        acceptedAt: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      mockFindOne.mockResolvedValueOnce(invite)
      expect(await getPendingInvite('tok')).toEqual(invite)
    })
  })

  describe('acceptInvite', () => {
    beforeEach(() => {
      mockHasPool.mockReturnValue(true)
    })
    const pendingInvite = {
      id: 'i1',
      workspaceId: 'w1',
      email: 'recipient@example.test',
      role: 'member',
      token: 'tok',
      acceptedAt: null,
      expiresAt: '2100-01-01T00:00:00.000Z',
    }

    it('rejects when token is invalid', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      await expect(acceptInvite('bad', 'u1')).rejects.toThrow('workspace.error.invalidInvite')
    })

    it('marks invite accepted and creates membership', async () => {
      const invite = {
        ...pendingInvite,
        role: 'admin',
      }
      mockFindOne
        .mockResolvedValueOnce(invite) // getPendingInvite
        .mockResolvedValueOnce(null) // existing membership
      mockFindById.mockResolvedValueOnce({ email: 'Recipient@Example.Test' })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 1 })
      const member = { workspaceId: 'w1', userId: 'u1', role: 'admin' }
      mockCreate.mockResolvedValueOnce({ data: member })

      const result = await acceptInvite('tok', 'u1')

      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
      expect(mockUpdateMany).toHaveBeenNthCalledWith(
        1,
        'workspaces',
        [
          { field: 'id', operator: '=', value: 'w1' },
          { field: 'deletedAt', operator: 'is_null' },
        ],
        { updatedAt: expect.any(String) },
      )
      expect(mockUpdateMany).toHaveBeenNthCalledWith(
        2,
        'workspace_invites',
        [
          { field: 'id', operator: '=', value: 'i1' },
          { field: 'acceptedAt', operator: 'is_null' },
          { field: 'expiresAt', operator: '>', value: expect.any(String) },
        ],
        expect.objectContaining({ acceptedAt: expect.any(String) }),
      )
      expect(result).toEqual(member)
    })

    it('returns existing membership without downgrading role', async () => {
      const existingMember = { workspaceId: 'w1', userId: 'u1', role: 'admin' }
      mockFindOne.mockResolvedValueOnce(pendingInvite).mockResolvedValueOnce(existingMember)
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 1 })

      const result = await acceptInvite('tok', 'u1')
      expect(result).toEqual(existingMember)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('rejects a token claimed by a concurrent acceptance before membership creation', async () => {
      mockFindOne.mockResolvedValueOnce(pendingInvite)
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 })

      await expect(acceptInvite('tok', 'u1')).rejects.toThrow('workspace.error.invalidInvite')
      expect(mockFindOne).toHaveBeenCalledTimes(1)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('does not consume an invite for a deleted workspace', async () => {
      mockFindOne.mockResolvedValueOnce(pendingInvite)
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 0 })

      await expect(acceptInvite('tok', 'u1')).rejects.toThrow('workspace.error.invalidInvite')
      expect(mockUpdateMany).toHaveBeenCalledTimes(1)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('rejects a missing membership result inside the transaction so the token can roll back', async () => {
      mockFindOne.mockResolvedValueOnce(pendingInvite).mockResolvedValueOnce(null)
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 1 })
      mockCreate.mockResolvedValueOnce({ data: null, affected: 0 })

      await expect(acceptInvite('tok', 'u1')).rejects.toThrow(
        'Failed to create workspace membership',
      )
      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
    })

    it.each([false, true])(
      'accepts without interactive transactions (hasPool: %s)',
      async (hasPool) => {
        mockHasPool.mockReturnValueOnce(hasPool)
        mockGetPool.mockReturnValue({})
        const workspace = { id: 'w1', deletedAt: null }
        const member = { workspaceId: 'w1', userId: 'u1', role: 'member' }
        mockFindOne
          .mockResolvedValueOnce(pendingInvite)
          .mockResolvedValueOnce(workspace)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(workspace)
        mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
        mockUpdateMany.mockResolvedValueOnce({ affected: 1 })
        mockCreate.mockResolvedValueOnce({ data: member })

        expect(await acceptInvite('tok', 'u1')).toEqual(member)
        expect(mockWithTransaction).not.toHaveBeenCalled()
        expect(mockUpdateMany).toHaveBeenCalledTimes(1)
      },
    )

    it('releases only its own claim if membership creation fails without a transaction', async () => {
      mockHasPool.mockReturnValueOnce(false)
      mockFindOne
        .mockResolvedValueOnce(pendingInvite)
        .mockResolvedValueOnce({ id: 'w1', deletedAt: null })
        .mockResolvedValueOnce(null)
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 1 })
      const insertError = new Error('Membership insert failed')
      mockCreate.mockRejectedValueOnce(insertError)

      await expect(acceptInvite('tok', 'u1')).rejects.toBe(insertError)

      const claimedAt = mockUpdateMany.mock.calls[0][2].acceptedAt
      expect(mockUpdateMany).toHaveBeenNthCalledWith(
        2,
        'workspace_invites',
        [
          { field: 'id', operator: '=', value: 'i1' },
          { field: 'acceptedAt', operator: '=', value: claimedAt },
        ],
        { acceptedAt: null },
      )
    })

    it('removes its new membership when a workspace is deleted during store-only acceptance', async () => {
      mockHasPool.mockReturnValueOnce(false)
      mockFindOne
        .mockResolvedValueOnce(pendingInvite)
        .mockResolvedValueOnce({ id: 'w1', deletedAt: null })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'w1', deletedAt: '2026-01-01T00:00:00.000Z' })
      mockFindById.mockResolvedValueOnce({ email: pendingInvite.email })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 })
      mockCreate.mockResolvedValueOnce({
        data: { workspaceId: 'w1', userId: 'u1', role: 'member' },
      })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })

      await expect(acceptInvite('tok', 'u1')).rejects.toThrow('workspace.error.invalidInvite')
      expect(mockDeleteMany).toHaveBeenCalledExactlyOnceWith('workspace_members', [
        { field: 'workspaceId', operator: '=', value: 'w1' },
        { field: 'userId', operator: '=', value: 'u1' },
      ])
    })
  })

  describe('updateMemberRole', () => {
    it('refuses to demote the last owner', async () => {
      mockFindOne.mockResolvedValueOnce({
        workspaceId: 'w1',
        userId: 'u1',
        role: 'owner',
      })
      mockFindMany.mockResolvedValueOnce([{ workspaceId: 'w1', userId: 'u1', role: 'owner' }])

      await expect(updateMemberRole('w1', 'u1', 'admin', 'owner')).rejects.toThrow(
        'workspace.error.lastOwner',
      )
    })

    it('allows demoting one owner when another exists', async () => {
      mockFindOne.mockResolvedValueOnce({
        workspaceId: 'w1',
        userId: 'u1',
        role: 'owner',
      })
      mockFindMany.mockResolvedValueOnce([
        { workspaceId: 'w1', userId: 'u1', role: 'owner' },
        { workspaceId: 'w1', userId: 'u2', role: 'owner' },
      ])
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 })

      const result = await updateMemberRole('w1', 'u1', 'admin', 'owner')
      expect(result.role).toBe('admin')
    })

    it('throws when the user is not a member', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      await expect(updateMemberRole('w1', 'u1', 'admin', 'owner')).rejects.toThrow(
        'workspace.error.notAMember',
      )
    })

    it('rejects an admin assigning owner (escalation guard) before any DB call', async () => {
      await expect(updateMemberRole('w1', 'u2', 'owner', 'admin')).rejects.toThrow(
        'workspace.error.cannotGrantHigherRole',
      )
      // Fails closed: the guard runs before the membership lookup.
      expect(mockFindOne).not.toHaveBeenCalled()
      expect(mockDeleteMany).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('allows an owner to assign owner', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u2', role: 'member' })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 })

      const result = await updateMemberRole('w1', 'u2', 'owner', 'owner')
      expect(result.role).toBe('owner')
    })

    it('allows an admin to assign admin or member', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u2', role: 'member' })
      mockUpdateMany.mockResolvedValueOnce({ affected: 1 })

      const result = await updateMemberRole('w1', 'u2', 'admin', 'admin')
      expect(result.role).toBe('admin')
    })
  })

  describe('removeMember', () => {
    it('refuses to remove the last owner', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'owner' })
      mockFindMany.mockResolvedValueOnce([{ userId: 'u1', role: 'owner' }])
      await expect(removeMember('w1', 'u1')).rejects.toThrow('workspace.error.lastOwner')
    })

    it('removes a non-owner member', async () => {
      mockFindOne.mockResolvedValueOnce({ workspaceId: 'w1', userId: 'u1', role: 'member' })
      mockDeleteMany.mockResolvedValueOnce({ affected: 1 })
      await expect(removeMember('w1', 'u1')).resolves.toBeUndefined()
      expect(mockDeleteMany).toHaveBeenCalled()
    })

    it('no-ops when the user is not a member', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      await expect(removeMember('w1', 'u1')).resolves.toBeUndefined()
      expect(mockDeleteMany).not.toHaveBeenCalled()
    })
  })
})
