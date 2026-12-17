/**
 * Tests for the impersonation bond accessor and convenience functions.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import {
  BOND_TYPE,
  endImpersonation,
  getProvider,
  hasProvider,
  listActiveImpersonations,
  requireProvider,
  setProvider,
  startImpersonation,
  verifyImpersonation,
} from '../provider.js'
import type {
  ImpersonationProvider,
  ImpersonationSession,
  StartImpersonationParams,
} from '../types.js'

const session: ImpersonationSession = {
  id: '5b0f6a52-2f4e-4a8c-9a49-2f7e8f1c0d11',
  actorId: 'admin-1',
  targetUserId: 'user-7',
  reason: 'Ticket #4821: checkout fails',
  startedAt: '2026-12-17T10:00:00.000Z',
  expiresAt: '2026-12-17T10:30:00.000Z',
  endedAt: null,
  active: true,
}

const createFakeProvider = (): ImpersonationProvider => ({
  name: 'fake',
  start: vi.fn(async () => ({ session, token: 'opaque-token' })),
  verify: vi.fn(async () => session),
  end: vi.fn(async () => ({ ...session, active: false, endedAt: '2026-12-17T10:05:00.000Z' })),
  listActive: vi.fn(async () => [session]),
})

describe('impersonation bond accessor', () => {
  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('uses the `impersonation` bond category', () => {
    expect(BOND_TYPE).toBe('impersonation')
  })

  it('reports no provider before one is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeUndefined()
  })

  it('requireProvider throws a message naming the fix when nothing is bonded', () => {
    expect(() => requireProvider()).toThrow(/Impersonation provider not configured/)
    expect(() => requireProvider()).toThrow(/@molecule\/api-impersonation-default/)
  })

  it('returns the bonded provider from every accessor', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(requireProvider()).toBe(provider)
  })
})

describe('impersonation convenience functions', () => {
  let provider: ImpersonationProvider

  beforeEach(() => {
    provider = createFakeProvider()
    setProvider(provider)
  })

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('startImpersonation passes the params through and returns the provider result', async () => {
    const params: StartImpersonationParams = {
      actorId: 'admin-1',
      actorRoles: ['support'],
      targetUserId: 'user-7',
      targetRoles: ['member'],
      reason: 'Ticket #4821: checkout fails',
      ttlSeconds: 600,
    }

    await expect(startImpersonation(params)).resolves.toEqual({ session, token: 'opaque-token' })
    expect(provider.start).toHaveBeenCalledWith(params)
  })

  it('verifyImpersonation delegates the token', async () => {
    await expect(verifyImpersonation('opaque-token')).resolves.toBe(session)
    expect(provider.verify).toHaveBeenCalledWith('opaque-token')
  })

  it('endImpersonation delegates the session id and who ended it', async () => {
    const ended = await endImpersonation(session.id, 'admin-1')

    expect(ended?.active).toBe(false)
    expect(provider.end).toHaveBeenCalledWith(session.id, 'admin-1')
  })

  it('listActiveImpersonations delegates the optional actor filter', async () => {
    await expect(listActiveImpersonations('admin-1')).resolves.toEqual([session])
    expect(provider.listActive).toHaveBeenCalledWith('admin-1')

    await listActiveImpersonations()
    expect(provider.listActive).toHaveBeenLastCalledWith(undefined)
  })

  it('every convenience function rejects when nothing is bonded', async () => {
    unbond(BOND_TYPE)

    await expect(
      startImpersonation({ actorId: 'a', targetUserId: 'b', reason: 'r' }),
    ).rejects.toThrow(/not configured/)
    await expect(verifyImpersonation('t')).rejects.toThrow(/not configured/)
    await expect(endImpersonation('s')).rejects.toThrow(/not configured/)
    await expect(listActiveImpersonations()).rejects.toThrow(/not configured/)
  })
})
