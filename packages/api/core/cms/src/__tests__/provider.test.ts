/**
 * Tests for the headless CMS bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as cms from '../index.js'
import {
  BOND_TYPE,
  getEntry,
  getEntryBySlug,
  getProvider,
  hasProvider,
  listEntries,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { CmsAsset, CmsEntry, CmsListResult, CmsProvider, CmsQueryOptions } from '../types.js'

interface PostFields {
  title: string
}

const post: CmsEntry<PostFields> = {
  id: 'post-1',
  contentType: 'post',
  slug: 'hello-world',
  locale: 'en-US',
  fields: { title: 'Hello, world' },
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  publishedAt: '2026-12-02T10:00:00.000Z',
}

const hero: CmsAsset = {
  id: 'asset-1',
  url: 'https://cdn.example.com/hero.png',
  title: 'Hero',
  mimeType: 'image/png',
  width: 1200,
  height: 630,
  sizeBytes: 48_213,
}

/**
 * Builds an in-memory provider over the single `post` entry. Its methods are
 * real generic implementations, so tests spy on them rather than replace them.
 * @param name - A label that makes two providers distinguishable.
 * @returns The provider.
 */
const createFakeProvider = (name = 'fake'): CmsProvider & { name: string } => ({
  name,
  async getEntry<T = Record<string, unknown>>(id: string): Promise<CmsEntry<T> | null> {
    return id === post.id ? (post as CmsEntry<unknown> as CmsEntry<T>) : null
  },
  async getEntryBySlug<T = Record<string, unknown>>(
    contentType: string,
    slug: string,
  ): Promise<CmsEntry<T> | null> {
    return contentType === post.contentType && slug === post.slug
      ? (post as CmsEntry<unknown> as CmsEntry<T>)
      : null
  },
  async listEntries<T = Record<string, unknown>>(
    options: CmsQueryOptions,
  ): Promise<CmsListResult<T>> {
    const items = options.contentType === post.contentType ? [post] : []
    return {
      items: items as CmsEntry<unknown>[] as CmsEntry<T>[],
      total: items.length,
      limit: options.limit ?? 100,
      offset: options.offset ?? 0,
    }
  },
})

describe('@molecule/api-cms provider accessors', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'cms' bond type", () => {
    expect(BOND_TYPE).toBe('cms')
    const provider = createFakeProvider()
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

    it('requireProvider throws an error naming the cms bond', () => {
      expect(() => requireProvider()).toThrow(/cms/)
    })

    it('every read rejects instead of resolving "not found"', async () => {
      await expect(getEntry('post-1')).rejects.toThrow(/cms/)
      await expect(getEntryBySlug('post', 'hello-world')).rejects.toThrow(/cms/)
      await expect(listEntries({ contentType: 'post' })).rejects.toThrow(/cms/)
    })

    it('validateBonds reports the missing cms bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*cms/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createFakeProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createFakeProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createFakeProvider('first')
      const second = createFakeProvider('second')
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('getEntry passes the id and options through and returns the typed entry', async () => {
      const provider = createFakeProvider()
      const spy = vi.spyOn(provider, 'getEntry')
      setProvider(provider)
      const options = { contentType: 'post', locale: 'en-US', preview: true }

      const entry = await getEntry<PostFields>('post-1', options)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('post-1', options)
      expect(entry).toEqual(post)
      expect(entry?.fields.title).toBe('Hello, world')
    })

    it('getEntry resolves null when the provider finds nothing', async () => {
      setProvider(createFakeProvider())
      await expect(getEntry('missing')).resolves.toBeNull()
    })

    it('getEntry passes undefined options through untouched', async () => {
      const provider = createFakeProvider()
      const spy = vi.spyOn(provider, 'getEntry')
      setProvider(provider)

      await getEntry('post-1')

      expect(spy).toHaveBeenCalledWith('post-1', undefined)
    })

    it('getEntryBySlug passes content type, slug and options through', async () => {
      const provider = createFakeProvider()
      const spy = vi.spyOn(provider, 'getEntryBySlug')
      setProvider(provider)
      const options = { locale: 'de-DE', preview: false }

      const entry = await getEntryBySlug<PostFields>('post', 'hello-world', options)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('post', 'hello-world', options)
      expect(entry?.slug).toBe('hello-world')
    })

    it('getEntryBySlug resolves null for an unknown slug', async () => {
      setProvider(createFakeProvider())
      await expect(getEntryBySlug('post', 'nope')).resolves.toBeNull()
    })

    it('listEntries passes every query option through and returns the page', async () => {
      const provider = createFakeProvider()
      const spy = vi.spyOn(provider, 'listEntries')
      setProvider(provider)
      const options: CmsQueryOptions = {
        contentType: 'post',
        locale: 'en-US',
        preview: false,
        filters: { category: 'news', featured: true, rating: 5 },
        orderBy: { field: 'publishDate', direction: 'desc' },
        limit: 10,
        offset: 20,
      }

      const page = await listEntries<PostFields>(options)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(options)
      expect(page).toEqual({ items: [post], total: 1, limit: 10, offset: 20 })
    })

    it('listEntries resolves an empty page when nothing matches', async () => {
      setProvider(createFakeProvider())
      await expect(listEntries({ contentType: 'page' })).resolves.toEqual({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      })
    })

    it('propagates a provider error instead of reporting "not found"', async () => {
      const outage = new Error('CMS unreachable')
      const provider = createFakeProvider()
      vi.spyOn(provider, 'getEntry').mockRejectedValue(outage)
      vi.spyOn(provider, 'getEntryBySlug').mockRejectedValue(outage)
      vi.spyOn(provider, 'listEntries').mockRejectedValue(outage)
      setProvider(provider)

      await expect(getEntry('post-1')).rejects.toBe(outage)
      await expect(getEntryBySlug('post', 'hello-world')).rejects.toBe(outage)
      await expect(listEntries({ contentType: 'post' })).rejects.toBe(outage)
    })

    it('exposes the optional getAsset through the bonded provider', async () => {
      const getAsset = vi.fn<NonNullable<CmsProvider['getAsset']>>().mockResolvedValue(hero)
      setProvider({ ...createFakeProvider(), getAsset })

      await expect(requireProvider().getAsset?.('asset-1')).resolves.toEqual(hero)
      expect(getAsset).toHaveBeenCalledWith('asset-1')
    })

    it('accepts a provider without getAsset', () => {
      setProvider(createFakeProvider())
      expect(requireProvider().getAsset).toBeUndefined()
    })
  })
})

describe('@molecule/api-cms barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(cms).sort()).toEqual([
      'BOND_TYPE',
      'getEntry',
      'getEntryBySlug',
      'getProvider',
      'hasProvider',
      'listEntries',
      'requireProvider',
      'setProvider',
    ])
  })
})
