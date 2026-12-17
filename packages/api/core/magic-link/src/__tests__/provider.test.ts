/**
 * Tests for the magic-link bond accessors and convenience delegates, against
 * the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond } from '@molecule/api-bond'

import * as magicLink from '../index.js'
import {
  BOND_TYPE,
  getProvider,
  hasProvider,
  issueMagicLink,
  pruneExpiredMagicLinks,
  requireProvider,
  revokeMagicLinksForEmail,
  setProvider,
  verifyAndConsumeMagicLink,
} from '../provider.js'
import type { MagicLinkIssued, MagicLinkProvider, MagicLinkVerifyResult } from '../types.js'

const issued: MagicLinkIssued = {
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  token: 'q2Zr0wJx1y8v9u7t6s5r4q3p2o1n0m9l8k7j6i5h4g3',
  email: 'ada@example.com',
  expiresAt: '2026-12-17T12:15:00.000Z',
}

const verified: MagicLinkVerifyResult = {
  valid: true,
  id: issued.id,
  email: issued.email,
  userId: 'user-1',
  redirectTo: '/dashboard',
  metadata: { plan: 'pro' },
}

const createMockProvider = (): MagicLinkProvider => ({
  name: 'mock',
  issue: vi.fn<MagicLinkProvider['issue']>().mockResolvedValue(issued),
  verifyAndConsume: vi.fn<MagicLinkProvider['verifyAndConsume']>().mockResolvedValue(verified),
  revokeForEmail: vi.fn<MagicLinkProvider['revokeForEmail']>().mockResolvedValue(2),
  pruneExpired: vi.fn<MagicLinkProvider['pruneExpired']>().mockResolvedValue(5),
})

describe('@molecule/api-magic-link provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'magic-link' bond type", () => {
    expect(BOND_TYPE).toBe('magic-link')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('reports no provider before one is bonded', () => {
    expect(getProvider()).toBeUndefined()
    expect(hasProvider()).toBe(false)
  })

  it('returns the bonded provider', () => {
    const provider = createMockProvider()
    setProvider(provider)

    expect(getProvider()).toBe(provider)
    expect(hasProvider()).toBe(true)
    expect(requireProvider()).toBe(provider)
  })

  it('names the fix when no provider is bonded', () => {
    expect(() => requireProvider()).toThrow(
      /Magic-link provider not configured\. Bond one at startup with setProvider\(provider\) from a bond such as '@molecule\/api-magic-link-default'/,
    )
  })

  it.each([
    ['issueMagicLink', () => issueMagicLink({ email: 'ada@example.com' })],
    ['verifyAndConsumeMagicLink', () => verifyAndConsumeMagicLink('token')],
    ['revokeMagicLinksForEmail', () => revokeMagicLinksForEmail('ada@example.com')],
    ['pruneExpiredMagicLinks', () => pruneExpiredMagicLinks()],
  ])('%s rejects when no provider is bonded', async (_name, call) => {
    await expect(call()).rejects.toThrow(/Magic-link provider not configured/)
  })

  it('exports the accessors, delegates and rules from the package entry', () => {
    expect(magicLink.setProvider).toBe(setProvider)
    expect(magicLink.issueMagicLink).toBe(issueMagicLink)
    expect(typeof magicLink.normalizeMagicLinkEmail).toBe('function')
    expect(typeof magicLink.validateMagicLinkRedirect).toBe('function')
    expect(typeof magicLink.MagicLinkError).toBe('function')
  })
})

describe('@molecule/api-magic-link convenience delegates', () => {
  let provider: MagicLinkProvider

  beforeEach(() => {
    unbond(BOND_TYPE)
    provider = createMockProvider()
    setProvider(provider)
  })

  it('issueMagicLink delegates and hides the token from serialization', async () => {
    const params = { email: 'ada@example.com', redirectTo: '/dashboard', ttlSeconds: 600 }

    const result = await issueMagicLink(params)

    expect(provider.issue).toHaveBeenCalledWith(params)
    expect(result.token).toBe(issued.token)
    expect(JSON.stringify(result)).not.toContain(issued.token)
    expect(result).toEqual({ id: issued.id, email: issued.email, expiresAt: issued.expiresAt })
  })

  it('verifyAndConsumeMagicLink delegates and returns a safe result unchanged', async () => {
    await expect(verifyAndConsumeMagicLink('the-token')).resolves.toEqual(verified)
    expect(provider.verifyAndConsume).toHaveBeenCalledWith('the-token')
  })

  it('verifyAndConsumeMagicLink passes failures through', async () => {
    vi.mocked(provider.verifyAndConsume).mockResolvedValueOnce({ valid: false, reason: 'used' })

    await expect(verifyAndConsumeMagicLink('the-token')).resolves.toEqual({
      valid: false,
      reason: 'used',
    })
  })

  it('verifyAndConsumeMagicLink keeps a valid result without a redirect as is', async () => {
    const bare: MagicLinkVerifyResult = { valid: true, id: issued.id, email: issued.email }
    vi.mocked(provider.verifyAndConsume).mockResolvedValueOnce(bare)

    await expect(verifyAndConsumeMagicLink('the-token')).resolves.toBe(bare)
  })

  it('verifyAndConsumeMagicLink drops an unsafe redirect a provider returned', async () => {
    vi.mocked(provider.verifyAndConsume).mockResolvedValueOnce({
      ...verified,
      redirectTo: '//evil.com',
    })

    const result = await verifyAndConsumeMagicLink('the-token')

    expect(result).toEqual({
      valid: true,
      id: issued.id,
      email: issued.email,
      userId: 'user-1',
      metadata: { plan: 'pro' },
    })
    expect(result).not.toHaveProperty('redirectTo')
  })

  it('revokeMagicLinksForEmail delegates', async () => {
    await expect(revokeMagicLinksForEmail('ada@example.com')).resolves.toBe(2)
    expect(provider.revokeForEmail).toHaveBeenCalledWith('ada@example.com')
  })

  it('pruneExpiredMagicLinks delegates', async () => {
    await expect(pruneExpiredMagicLinks()).resolves.toBe(5)
    expect(provider.pruneExpired).toHaveBeenCalledTimes(1)
  })

  it('propagates provider errors', async () => {
    vi.mocked(provider.issue).mockRejectedValueOnce(
      new magicLink.MagicLinkError('invalid_email', 'Enter a valid email address.'),
    )

    await expect(issueMagicLink({ email: 'nope' })).rejects.toMatchObject({
      code: 'invalid_email',
      statusCode: 400,
    })
  })
})
