/**
 * Tests for list options: page size, cursors, `query` filters, the
 * quoting helper and next-page detection.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { toWooId } from '../ids.js'
import {
  listParams,
  nextCursor,
  quoteSearchValue,
  WOOCOMMERCE_ORDER_FILTERS,
  WOOCOMMERCE_PRODUCT_FILTERS,
} from '../search.js'

/**
 * Runs a synchronous call that must throw and returns what it threw.
 * @param run - The call.
 * @returns The thrown value.
 */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

describe('listParams', () => {
  const products = (options?: Parameters<typeof listParams>[1]): ReturnType<typeof listParams> =>
    listParams('listProducts', options, WOOCOMMERCE_PRODUCT_FILTERS)

  it('asks for the first page of 20 by default', () => {
    const { page, perPage, params } = products()
    expect([page, perPage]).toEqual([1, 20])
    expect(params.toString()).toBe('page=1&per_page=20')
  })

  it.each([
    [1, 1],
    [55, 55],
    [100, 100],
    [500, 100],
    [0, 1],
    [-3, 1],
    [7.9, 7],
    ['30', 30],
    ['lots', 20],
    [Number.NaN, 20],
  ])('clamps limit %s to %s', (limit, expected) => {
    expect(products({ limit: limit as number }).perPage).toBe(expected)
  })

  it('reads the page from a cursor it issued', () => {
    const { page, params } = products({ cursor: 'page:3' })
    expect(page).toBe(3)
    expect(params.get('page')).toBe('3')
  })

  it.each(['3', 'page:0', 'page:-1', 'page:1x', 'eyJsYXN0X2lkIjo0fQ==', 'page:9999999999'])(
    'refuses the foreign or forged cursor %s',
    (cursor) => {
      const error = thrownBy(() => products({ cursor }))
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain('nextCursor of a previous listProducts page')
    },
  )

  it('passes documented filters through, repeated and array keys included', () => {
    const { params } = products({
      query: 'status=publish&category=15&search=blue+tee&include[]=1&include[]=2',
    })
    expect(params.get('status')).toBe('publish')
    expect(params.get('category')).toBe('15')
    expect(params.get('search')).toBe('blue tee')
    expect(params.getAll('include[]')).toEqual(['1', '2'])
  })

  it('ignores a leading ? and an empty query', () => {
    expect(products({ query: '?status=publish' }).params.get('status')).toBe('publish')
    expect(products({ query: '' }).params.toString()).toBe('page=1&per_page=20')
  })

  it.each([
    ['Shopify syntax', 'status:active title:"tee"'],
    ['a paging override', 'per_page=1000'],
    ['a page override', 'page=5'],
    ['an offset', 'offset=40'],
    ['a field selector', '_fields=id'],
    ['a typo (WordPress would ignore it and list drafts)', 'stauts=publish'],
  ])('refuses %s', (_label, query) => {
    const error = thrownBy(() => products({ query }))
    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toContain('unknown filter')
    expect((error as Error).message).toContain('allowed: search, after')
  })

  it('lets orders filter by status and customer but never reorder', () => {
    const orders = (query: string): unknown =>
      thrownBy(() => listParams('listOrders', { query }, WOOCOMMERCE_ORDER_FILTERS))
    expect(
      listParams(
        'listOrders',
        { query: 'status=processing&customer=7' },
        WOOCOMMERCE_ORDER_FILTERS,
      ).params.toString(),
    ).toBe('status=processing&customer=7&page=1&per_page=20')
    expect(orders('orderby=total')).toBeInstanceOf(TypeError)
    expect(orders('order=asc')).toBeInstanceOf(TypeError)
  })

  it('refuses options that are not an object, and non-string cursor or query', () => {
    expect(thrownBy(() => products('status=publish' as never))).toBeInstanceOf(TypeError)
    expect(thrownBy(() => products({ cursor: ['page:2'] as never }))).toBeInstanceOf(TypeError)
    expect(thrownBy(() => products({ query: { status: 'publish' } as never }))).toBeInstanceOf(
      TypeError,
    )
  })

  it('treats null options and null fields as absent', () => {
    expect(products(null as never).page).toBe(1)
    expect(products({ limit: null, cursor: null, query: null } as never).perPage).toBe(20)
  })
})

describe('quoteSearchValue', () => {
  it('keeps user text ONE value: it cannot add filters', () => {
    const typed = 'tee&status=draft'
    const { params } = listParams(
      'listProducts',
      { query: `status=publish&search=${quoteSearchValue(typed)}` },
      WOOCOMMERCE_PRODUCT_FILTERS,
    )
    expect(params.getAll('status')).toEqual(['publish'])
    expect(params.get('search')).toBe(typed)
  })

  it('round-trips plus signs, spaces, percent signs and non-ASCII text', () => {
    const typed = `a+b 100% caf${String.fromCodePoint(0xe9)} #1`
    const { params } = listParams(
      'listProducts',
      { query: `search=${quoteSearchValue(typed)}` },
      WOOCOMMERCE_PRODUCT_FILTERS,
    )
    expect(params.get('search')).toBe(typed)
  })

  it('refuses a non-string', () => {
    expect(thrownBy(() => quoteSearchValue(['a'] as never))).toBeInstanceOf(TypeError)
  })
})

describe('nextCursor', () => {
  it('follows X-WP-TotalPages', () => {
    const headers = new Headers({ 'X-WP-TotalPages': '3' })
    expect(nextCursor({ page: 1, perPage: 20, count: 20 }, headers)).toBe('page:2')
    expect(nextCursor({ page: 2, perPage: 20, count: 5 }, headers)).toBe('page:3')
    expect(nextCursor({ page: 3, perPage: 20, count: 20 }, headers)).toBeUndefined()
  })

  it('treats zero total pages as the end', () => {
    expect(
      nextCursor({ page: 1, perPage: 20, count: 0 }, new Headers({ 'X-WP-TotalPages': '0' })),
    ).toBeUndefined()
  })

  it('falls back to a Link rel="next" header', () => {
    const next = new Headers({
      Link: '<https://shop.example.com/wp-json/wc/v3/products?page=2>; rel="next"',
    })
    const prev = new Headers({
      Link: '<https://shop.example.com/wp-json/wc/v3/products?page=1>; rel="prev"',
    })
    expect(nextCursor({ page: 1, perPage: 20, count: 20 }, next)).toBe('page:2')
    expect(nextCursor({ page: 2, perPage: 20, count: 20 }, prev)).toBeUndefined()
  })

  it('falls back to a full page when no paging header arrived', () => {
    expect(nextCursor({ page: 1, perPage: 20, count: 20 }, new Headers())).toBe('page:2')
    expect(nextCursor({ page: 2, perPage: 20, count: 19 }, new Headers())).toBeUndefined()
    expect(nextCursor({ page: 2, perPage: 20, count: 0 }, new Headers())).toBeUndefined()
  })
})

describe('toWooId', () => {
  it('accepts a positive integer as a string or number', () => {
    expect(toWooId('123')).toBe('123')
    expect(toWooId(' 42 ')).toBe('42')
    expect(toWooId(727)).toBe('727')
  })

  it.each([
    '',
    '0',
    '007',
    '-1',
    '1.5',
    '#1001',
    'classic-tee',
    'ada@example.com',
    'gid://shopify/Product/1',
    '1/../2',
    '123456789012345678901',
    0,
    -4,
    1.5,
    Number.MAX_SAFE_INTEGER + 2,
    null,
    undefined,
    {},
  ])('refuses %s', (id) => {
    expect(toWooId(id)).toBeUndefined()
  })
})
