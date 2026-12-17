/**
 * Tests for listProducts / getProduct: variables, mapping, completion of
 * variants past the first page, and not-found handling.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { provider, ShopifyApiError } from '../index.js'
import {
  GET_PRODUCT,
  GET_VARIANTS_FIRST,
  LIST_PRODUCTS,
  LIST_VARIANTS_FIRST,
  MEDIA_FIRST,
  PRODUCT_PAGE_MAX,
  PRODUCT_VARIANTS_PAGE,
  VARIANTS_PAGE_FIRST,
} from '../queries.js'
import {
  callAt,
  connection,
  dataResponse,
  mockFetch,
  productNode,
  rejectionOf,
  respondWith,
  useShopifyTestEnv,
  variantNode,
} from './helpers.js'

const SHOP = { currencyCode: 'CAD' }

describe('listProducts', () => {
  useShopifyTestEnv()

  it('maps a page of products in the shop currency', async () => {
    respondWith(dataResponse({ shop: SHOP, products: connection([productNode(1)]) }))

    await expect(provider.listProducts()).resolves.toEqual({
      products: [
        {
          id: 'gid://shopify/Product/1',
          handle: 'product-1',
          title: 'Product 1',
          description: 'Description 1',
          status: 'active',
          variants: [
            {
              id: 'gid://shopify/ProductVariant/101',
              title: 'Variant 101',
              sku: 'SKU-101',
              price: { amount: '19.99', currencyCode: 'CAD' },
              inventoryQuantity: 101,
            },
          ],
          images: ['https://cdn.shopify.com/p1.jpg'],
          tags: ['summer'],
          updatedAt: '2026-12-17T15:00:00Z',
        },
      ],
    })
  })

  it('sends the default page size and nested sizes as variables', async () => {
    respondWith(dataResponse({ shop: SHOP, products: connection([]) }))

    await provider.listProducts()

    expect(callAt(0).query).toBe(LIST_PRODUCTS)
    expect(callAt(0).variables).toEqual({
      first: PRODUCT_PAGE_MAX,
      variantsFirst: LIST_VARIANTS_FIRST,
      mediaFirst: MEDIA_FIRST,
    })
  })

  it('passes cursor and query as variables, never inside the document', async () => {
    const query = 'status:active title:"x") { id } #'
    respondWith(dataResponse({ shop: SHOP, products: connection([]) }))

    await provider.listProducts({ limit: 5, cursor: 'eyJsYXN0X2lkIjo1fQ==', query })

    expect(callAt(0).query).toBe(LIST_PRODUCTS)
    expect(callAt(0).variables).toMatchObject({
      first: 5,
      after: 'eyJsYXN0X2lkIjo1fQ==',
      query,
    })
  })

  it.each([
    [0, 1],
    [-3, 1],
    [7.9, 7],
    [500, PRODUCT_PAGE_MAX],
    [Number.NaN, PRODUCT_PAGE_MAX],
    [Number.POSITIVE_INFINITY, PRODUCT_PAGE_MAX],
  ])('clamps limit %s to %s', async (limit, first) => {
    respondWith(dataResponse({ shop: SHOP, products: connection([]) }))
    await provider.listProducts({ limit })
    expect(callAt(0).variables?.first).toBe(first)
  })

  it('reads a numeric-string limit (an unparsed query parameter) as its number', async () => {
    respondWith(dataResponse({ shop: SHOP, products: connection([]) }))
    await provider.listProducts({ limit: '3' as unknown as number })
    expect(callAt(0).variables?.first).toBe(3)
  })

  it('treats an empty cursor and query as absent', async () => {
    respondWith(dataResponse({ shop: SHOP, products: connection([]) }))
    await provider.listProducts({ cursor: '', query: '' })
    expect(callAt(0).variables).not.toHaveProperty('after')
    expect(callAt(0).variables).not.toHaveProperty('query')
  })

  it('rejects a non-string cursor or query (e.g. a repeated query parameter)', async () => {
    await expect(
      provider.listProducts({ cursor: ['a', 'b'] as unknown as string }),
    ).rejects.toThrow(TypeError)
    await expect(provider.listProducts({ query: { $ne: 1 } as unknown as string })).rejects.toThrow(
      /listProducts query must be a string/,
    )
    await expect(provider.listProducts('status:active' as never)).rejects.toThrow(
      /options must be an object/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns nextCursor only while Shopify reports a next page', async () => {
    respondWith(
      dataResponse({ shop: SHOP, products: connection([productNode(1)], 'cursor-2') }),
      dataResponse({ shop: SHOP, products: connection([productNode(2)]) }),
    )

    const first = await provider.listProducts()
    const second = await provider.listProducts({ cursor: first.nextCursor })

    expect(first.nextCursor).toBe('cursor-2')
    expect(callAt(1).variables?.after).toBe('cursor-2')
    expect(second).not.toHaveProperty('nextCursor')
  })

  it('completes a product whose variants span several pages', async () => {
    const firstPage = Array.from({ length: LIST_VARIANTS_FIRST }, (_, i) => variantNode(i + 1))
    respondWith(
      dataResponse({
        shop: SHOP,
        products: connection([
          productNode(1, { variants: connection(firstPage, 'variants-2') }),
          productNode(2),
        ]),
      }),
      dataResponse({
        product: { variants: connection([variantNode(11), variantNode(12)], 'variants-3') },
      }),
      dataResponse({ product: { variants: connection([variantNode(13)]) } }),
    )

    const { products } = await provider.listProducts()

    expect(products.map((product) => product.id)).toEqual([
      'gid://shopify/Product/1',
      'gid://shopify/Product/2',
    ])
    expect(products[0]?.variants.map((variant) => variant.id)).toEqual(
      Array.from({ length: 13 }, (_, i) => `gid://shopify/ProductVariant/${i + 1}`),
    )
    expect(products[0]?.variants.every((v) => v.price.currencyCode === 'CAD')).toBe(true)
    expect(callAt(1).query).toBe(PRODUCT_VARIANTS_PAGE)
    expect(callAt(1).variables).toEqual({
      id: 'gid://shopify/Product/1',
      first: VARIANTS_PAGE_FIRST,
      after: 'variants-2',
    })
    expect(callAt(2).variables?.after).toBe('variants-3')
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('drops a product deleted while its variants were being completed', async () => {
    respondWith(
      dataResponse({
        shop: SHOP,
        products: connection([
          productNode(1, { variants: connection([variantNode(1)], 'more') }),
          productNode(2),
        ]),
      }),
      dataResponse({ product: null }),
    )

    const { products } = await provider.listProducts()

    expect(products.map((product) => product.id)).toEqual(['gid://shopify/Product/2'])
  })

  it('throws when variant paging never ends', async () => {
    respondWith(
      dataResponse({
        shop: SHOP,
        products: connection([productNode(1, { variants: connection([variantNode(1)], 'loop') })]),
      }),
      dataResponse({ product: { variants: connection([variantNode(2)], 'loop') } }),
    )

    const error = (await rejectionOf(() => provider.listProducts())) as ShopifyApiError
    expect(error).toBeInstanceOf(ShopifyApiError)
    expect(error.message).toMatch(/product\.variants paging did not end/)
  })

  it.each([
    ['ACTIVE', 'active'],
    ['ARCHIVED', 'archived'],
    ['DRAFT', 'draft'],
    ['UNLISTED', 'draft'],
    ['SOMETHING_NEW', 'draft'],
  ])('maps status %s to %s', async (status, expected) => {
    respondWith(dataResponse({ shop: SHOP, products: connection([productNode(1, { status })]) }))
    const { products } = await provider.listProducts()
    expect(products[0]?.status).toBe(expected)
  })

  it('keeps only ready images, in order, and omits empty optional fields', async () => {
    respondWith(
      dataResponse({
        shop: SHOP,
        products: connection([
          productNode(1, {
            description: '',
            tags: [],
            updatedAt: null,
            media: {
              nodes: [
                {},
                { image: { url: 'https://cdn.shopify.com/a.jpg' } },
                { image: null },
                { image: { url: 'https://cdn.shopify.com/b.jpg' } },
              ],
            },
            variants: connection([variantNode(1, { sku: null, inventoryQuantity: null })]),
          }),
        ]),
      }),
    )

    const [product] = (await provider.listProducts()).products

    expect(product?.images).toEqual([
      'https://cdn.shopify.com/a.jpg',
      'https://cdn.shopify.com/b.jpg',
    ])
    expect(product?.tags).toEqual([])
    expect(product).not.toHaveProperty('description')
    expect(product).not.toHaveProperty('updatedAt')
    expect(product?.variants[0]).toEqual({
      id: 'gid://shopify/ProductVariant/1',
      title: 'Variant 1',
      price: { amount: '19.99', currencyCode: 'CAD' },
    })
  })

  it('keeps a negative inventory quantity (overselling allowed)', async () => {
    respondWith(
      dataResponse({
        shop: SHOP,
        products: connection([
          productNode(1, { variants: connection([variantNode(1, { inventoryQuantity: -2 })]) }),
        ]),
      }),
    )
    const [product] = (await provider.listProducts()).products
    expect(product?.variants[0]?.inventoryQuantity).toBe(-2)
  })

  it.each([
    ['a missing shop currency', { shop: {}, products: connection([]) }, /shop\.currencyCode/],
    ['a missing products connection', { shop: SHOP }, /products is not an object/],
    [
      'a product without a handle',
      { shop: SHOP, products: connection([productNode(1, { handle: null })]) },
      /products\.nodes\[0\]\.handle/,
    ],
    [
      'a variant with a non-decimal price',
      {
        shop: SHOP,
        products: connection([
          productNode(1, { variants: connection([variantNode(1, { price: 'free' })]) }),
        ]),
      },
      /variants\.nodes\[0\]\.price is not a decimal amount/,
    ],
    [
      'a next page without a cursor',
      { shop: SHOP, products: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } },
      /products\.pageInfo\.endCursor/,
    ],
  ])('rejects %s as an unexpected body', async (_label, data, message) => {
    respondWith(dataResponse(data as Record<string, unknown>))
    const error = await rejectionOf(() => provider.listProducts())
    expect(error).toBeInstanceOf(ShopifyApiError)
    expect((error as Error).message).toMatch(message)
  })
})

describe('getProduct', () => {
  useShopifyTestEnv()

  it('reads a product by global id with the single-record sizes', async () => {
    respondWith(dataResponse({ shop: SHOP, product: productNode(5) }))

    const product = await provider.getProduct('gid://shopify/Product/5')

    expect(product?.id).toBe('gid://shopify/Product/5')
    expect(callAt(0).query).toBe(GET_PRODUCT)
    expect(callAt(0).variables).toEqual({
      id: 'gid://shopify/Product/5',
      variantsFirst: GET_VARIANTS_FIRST,
      mediaFirst: MEDIA_FIRST,
    })
  })

  it('accepts the numeric id a webhook payload carries', async () => {
    respondWith(dataResponse({ shop: SHOP, product: productNode(5) }))

    await provider.getProduct('5')

    expect(callAt(0).variables?.id).toBe('gid://shopify/Product/5')
  })

  it('returns null when Shopify has no such product', async () => {
    respondWith(dataResponse({ shop: SHOP, product: null }))
    await expect(provider.getProduct('gid://shopify/Product/404')).resolves.toBeNull()
  })

  it.each([
    'classic-tee',
    'gid://shopify/Order/5',
    'gid://shopify/Product/5/extra',
    'gid://shopify/Product/abc',
    '',
    '#1001',
    '5; DROP',
  ])('returns null without a request for %j', async (id) => {
    await expect(provider.getProduct(id)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null without a request for a non-string id', async () => {
    await expect(provider.getProduct(5 as unknown as string)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('completes every variant past the first page', async () => {
    const firstPage = Array.from({ length: GET_VARIANTS_FIRST }, (_, i) => variantNode(i + 1))
    respondWith(
      dataResponse({
        shop: SHOP,
        product: productNode(5, { variants: connection(firstPage, 'p2') }),
      }),
      dataResponse({ product: { variants: connection([variantNode(101)]) } }),
    )

    const product = await provider.getProduct('5')

    expect(product?.variants).toHaveLength(GET_VARIANTS_FIRST + 1)
    expect(product?.variants.at(-1)?.id).toBe('gid://shopify/ProductVariant/101')
  })

  it('returns null when the product is deleted while its variants are completed', async () => {
    respondWith(
      dataResponse({ shop: SHOP, product: productNode(5, { variants: connection([], 'p2') }) }),
      dataResponse({ product: null }),
    )
    await expect(provider.getProduct('5')).resolves.toBeNull()
  })
})
