/**
 * Tests for the short-links bond accessors and convenience delegates, against
 * the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond } from '@molecule/api-bond'

import * as shortLinks from '../index.js'
import {
  BOND_TYPE,
  createShortLink,
  deactivateShortLink,
  deleteShortLink,
  getProvider,
  getShortLink,
  hasProvider,
  listShortLinks,
  requireProvider,
  resolveShortLink,
  setProvider,
} from '../provider.js'
import type { ShortLink, ShortLinksProvider } from '../types.js'

const link: ShortLink = {
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  code: 'spring-sale',
  targetUrl: 'https://example.com/sale',
  clicks: 3,
  expiresAt: null,
  active: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

const createMockProvider = (): ShortLinksProvider => ({
  name: 'mock',
  create: vi.fn<ShortLinksProvider['create']>().mockResolvedValue(link),
  resolve: vi.fn<ShortLinksProvider['resolve']>().mockResolvedValue(link),
  getByCode: vi.fn<ShortLinksProvider['getByCode']>().mockResolvedValue(link),
  list: vi.fn<ShortLinksProvider['list']>().mockResolvedValue([link]),
  deactivate: vi.fn<ShortLinksProvider['deactivate']>().mockResolvedValue(undefined),
  delete: vi.fn<ShortLinksProvider['delete']>().mockResolvedValue(undefined),
})

describe('@molecule/api-short-links provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'short-links' bond type", () => {
    expect(BOND_TYPE).toBe('short-links')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error that names setProvider and keeps the cause', () => {
      let caught: unknown
      try {
        requireProvider()
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toMatch(/Short-links provider not configured/)
      expect((caught as Error).message).toMatch(/setProvider/)
      expect((caught as Error).cause).toBeInstanceOf(Error)
    })

    it('every convenience delegate rejects', async () => {
      await expect(createShortLink({ targetUrl: 'https://example.com' })).rejects.toThrow(
        /not configured/,
      )
      await expect(resolveShortLink('abc')).rejects.toThrow(/not configured/)
      await expect(getShortLink('abc')).rejects.toThrow(/not configured/)
      await expect(listShortLinks()).rejects.toThrow(/not configured/)
      await expect(deactivateShortLink('abc')).rejects.toThrow(/not configured/)
      await expect(deleteShortLink('abc')).rejects.toThrow(/not configured/)
    })
  })

  describe('when a provider is bonded', () => {
    let provider: ShortLinksProvider

    beforeEach(() => {
      provider = createMockProvider()
      setProvider(provider)
    })

    it('hasProvider, getProvider and requireProvider return it', () => {
      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('createShortLink delegates the input', async () => {
      const input = { targetUrl: 'https://example.com/sale', code: 'spring-sale' }
      await expect(createShortLink(input)).resolves.toBe(link)
      expect(provider.create).toHaveBeenCalledWith(input)
    })

    it('resolveShortLink delegates the code and click details', async () => {
      const click = { referrer: 'https://news.example', userAgent: 'UA', country: 'US' }
      await expect(resolveShortLink('spring-sale', click)).resolves.toBe(link)
      expect(provider.resolve).toHaveBeenCalledWith('spring-sale', click)
    })

    it('resolveShortLink passes null through for an unresolvable code', async () => {
      vi.mocked(provider.resolve).mockResolvedValueOnce(null)
      await expect(resolveShortLink('gone-link')).resolves.toBeNull()
      expect(provider.resolve).toHaveBeenCalledWith('gone-link', undefined)
    })

    it('getShortLink delegates to getByCode', async () => {
      await expect(getShortLink('spring-sale')).resolves.toBe(link)
      expect(provider.getByCode).toHaveBeenCalledWith('spring-sale')
    })

    it('listShortLinks delegates the options', async () => {
      const options = { createdBy: 'user-1', limit: 10, offset: 20 }
      await expect(listShortLinks(options)).resolves.toEqual([link])
      expect(provider.list).toHaveBeenCalledWith(options)
    })

    it('deactivateShortLink and deleteShortLink delegate the code', async () => {
      await expect(deactivateShortLink('spring-sale')).resolves.toBeUndefined()
      expect(provider.deactivate).toHaveBeenCalledWith('spring-sale')
      await expect(deleteShortLink('spring-sale')).resolves.toBeUndefined()
      expect(provider.delete).toHaveBeenCalledWith('spring-sale')
    })

    it('propagates a provider rejection unchanged', async () => {
      const failure = new shortLinks.ShortLinkError('code_taken', 'taken')
      vi.mocked(provider.create).mockRejectedValueOnce(failure)
      await expect(createShortLink({ targetUrl: 'https://example.com' })).rejects.toBe(failure)
    })
  })

  it('the package entry re-exports the accessors, delegates, errors and validators', () => {
    expect(shortLinks.setProvider).toBe(setProvider)
    expect(shortLinks.requireProvider).toBe(requireProvider)
    expect(shortLinks.resolveShortLink).toBe(resolveShortLink)
    expect(typeof shortLinks.ShortLinkError).toBe('function')
    expect(typeof shortLinks.isShortLinkError).toBe('function')
    expect(typeof shortLinks.validateTargetUrl).toBe('function')
    expect(typeof shortLinks.validateShortLinkCode).toBe('function')
  })
})
