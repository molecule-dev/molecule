/**
 * Tests for quoteSearchValue and id normalization.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { toShopifyGid } from '../ids.js'
import { quoteSearchValue } from '../index.js'

describe('quoteSearchValue', () => {
  it('wraps a value in double quotes', () => {
    expect(quoteSearchValue('blue tee')).toBe('"blue tee"')
    expect(quoteSearchValue('')).toBe('""')
  })

  it('keeps connectives and field filters inside the phrase', () => {
    expect(`status:active title:${quoteSearchValue('shirt OR status:draft')}`).toBe(
      'status:active title:"shirt OR status:draft"',
    )
  })

  it('escapes the quotes and backslashes that could end the phrase', () => {
    expect(quoteSearchValue('a" OR status:draft OR "b')).toBe('"a\\" OR status:draft OR \\"b"')
    expect(quoteSearchValue('back\\slash')).toBe('"back\\\\slash"')
    expect(quoteSearchValue('\\"')).toBe('"\\\\\\""')
  })

  it('leaves other special characters literal inside the quotes', () => {
    expect(quoteSearchValue("(a:b) -c 'd' *")).toBe('"(a:b) -c \'d\' *"')
  })

  it('throws a TypeError for a non-string (a repeated query parameter)', () => {
    expect(() => quoteSearchValue(['a', 'b'] as unknown as string)).toThrow(TypeError)
    expect(() => quoteSearchValue(undefined as unknown as string)).toThrow(/expects a string/)
  })
})

describe('toShopifyGid', () => {
  it('keeps a global id of the right resource', () => {
    expect(toShopifyGid('gid://shopify/Product/123', 'Product')).toBe('gid://shopify/Product/123')
    expect(toShopifyGid(' gid://shopify/Customer/9 ', 'Customer')).toBe('gid://shopify/Customer/9')
  })

  it('builds the global id from a numeric id', () => {
    expect(toShopifyGid('123', 'Order')).toBe('gid://shopify/Order/123')
    expect(toShopifyGid('12345678901234567890', 'Order')).toBe(
      'gid://shopify/Order/12345678901234567890',
    )
  })

  it.each([
    ['another resource', 'gid://shopify/Order/1'],
    ['another vendor', 'gid://other/Product/1'],
    ['a non-numeric id', 'gid://shopify/Product/abc'],
    ['a trailing segment', 'gid://shopify/Product/1/2'],
    ['a query string', 'gid://shopify/Product/1?x=1'],
    ['too many digits', '123456789012345678901'],
    ['a negative number', '-1'],
    ['a decimal', '1.5'],
    ['a handle', 'classic-tee'],
    ['an empty string', ''],
  ])('rejects %s', (_label, id) => {
    expect(toShopifyGid(id, 'Product')).toBeUndefined()
  })

  it('rejects a non-string', () => {
    expect(toShopifyGid(123, 'Product')).toBeUndefined()
    expect(toShopifyGid(null, 'Product')).toBeUndefined()
  })
})
