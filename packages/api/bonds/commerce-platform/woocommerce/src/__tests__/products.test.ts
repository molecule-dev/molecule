/**
 * Tests for products: listing, reading, variants, mapping and the store
 * currency cache.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { WOOCOMMERCE_CURRENCY_CACHE_MS } from '../currency.js'
import { WooCommerceApiError } from '../errors.js'
import { getProduct, listProducts, WOOCOMMERCE_VARIATION_CONCURRENCY } from '../products.js'
import {
  callTo,
  currencyResponse,
  invalidIdResponse,
  jsonResponse,
  listResponse,
  mockFetch,
  productRecord,
  recordedCalls,
  rejectionOf,
  route,
  useWooTestEnv,
  variationRecord,
} from './helpers.js'

/** The variations of product 10, on two pages. */
const VARIATIONS_PAGE_1 = '/products/10/variations?page=1&per_page=100'
const VARIATIONS_PAGE_2 = '/products/10/variations?page=2&per_page=100'

describe('listProducts', () => {
  useWooTestEnv()

  it('maps a simple product to the core shape with the store currency', async () => {
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': currencyResponse('EUR'),
    })
    const page = await listProducts()
    expect(page).toEqual({
      products: [
        {
          id: '1',
          handle: 'product-1',
          title: 'Product 1',
          description: 'Description 1',
          status: 'active',
          variants: [
            {
              id: '1',
              title: 'Product 1',
              sku: 'SKU-1',
              price: { amount: '19.99', currencyCode: 'EUR' },
              inventoryQuantity: 5,
            },
          ],
          images: ['https://shop.example.com/p1.jpg'],
          tags: ['summer'],
          updatedAt: '2026-12-17T15:00:00Z',
        },
      ],
    })
    expect(callTo('/products').url.search).toBe('?page=1&per_page=20')
  })

  it('returns the next cursor from X-WP-TotalPages and requests the page it names', async () => {
    route({
      '/products?page=1&per_page=2': listResponse([productRecord(1), productRecord(2)], 2),
      '/products?page=2&per_page=2': listResponse([productRecord(3)], 2),
      '/data/currencies/current': currencyResponse(),
    })
    const first = await listProducts({ limit: 2 })
    expect(first.products.map((product) => product.id)).toEqual(['1', '2'])
    expect(first.nextCursor).toBe('page:2')
    const second = await listProducts({ limit: 2, cursor: first.nextCursor })
    expect(second.products.map((product) => product.id)).toEqual(['3'])
    expect(second.nextCursor).toBeUndefined()
    expect(second).not.toHaveProperty('nextCursor')
  })

  it('sends documented filters and refuses an unknown one before any request', async () => {
    route({
      '/products': listResponse([]),
      '/data/currencies/current': currencyResponse(),
    })
    await listProducts({ query: 'status=publish&search=blue%20tee' })
    expect(callTo('/products').url.searchParams.get('status')).toBe('publish')
    expect(callTo('/products').url.searchParams.get('search')).toBe('blue tee')

    mockFetch.mockClear()
    await expect(listProducts({ query: 'status:active' })).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads every page of a variable product and keeps only enabled, priced variations', async () => {
    route({
      '/products': listResponse([
        productRecord(10, { type: 'variable', price: '25.00', variations: [101, 102, 103, 104] }),
      ]),
      '/data/currencies/current': currencyResponse(),
      [VARIATIONS_PAGE_1]: listResponse(
        [
          variationRecord(101),
          variationRecord(102, { status: 'private' }),
          variationRecord(103, { price: '' }),
        ],
        2,
      ),
      [VARIATIONS_PAGE_2]: listResponse(
        [
          variationRecord(104, {
            sku: '',
            price: '27.5',
            manage_stock: false,
            stock_quantity: null,
            attributes: [
              { id: 1, name: 'Size', option: 'Small' },
              { id: 0, name: 'Color', option: '' },
            ],
          }),
        ],
        2,
      ),
    })
    const { products } = await listProducts()
    expect(products[0]?.variants).toEqual([
      {
        id: '101',
        title: 'Large / Blue',
        sku: 'SKU-101',
        price: { amount: '25.00', currencyCode: 'USD' },
        inventoryQuantity: 7,
      },
      { id: '104', title: 'Small', price: { amount: '27.5', currencyCode: 'USD' } },
    ])
  })

  it('titles a variation without attribute values by its name, else the product title', async () => {
    route({
      '/products': listResponse([
        productRecord(10, { type: 'variable', name: 'Tee &amp; Cap', variations: [1, 2] }),
      ]),
      '/data/currencies/current': currencyResponse(),
      '/products/10/variations': listResponse([
        variationRecord(1, { attributes: [], name: 'Tee &amp; Cap - Gift' }),
        variationRecord(2, { attributes: [] }),
      ]),
    })
    const { products } = await listProducts()
    expect(products[0]?.variants.map((variant) => variant.title)).toEqual([
      'Tee & Cap - Gift',
      'Tee & Cap',
    ])
  })

  it('gives a grouped product no variants and an unpriced simple product none either', async () => {
    route({
      '/products': listResponse([
        productRecord(1, { type: 'grouped', price: '10.00' }),
        productRecord(2, { price: '' }),
        productRecord(3, { type: 'external', manage_stock: false }),
      ]),
      '/data/currencies/current': currencyResponse(),
    })
    const { products } = await listProducts()
    expect(products[0]?.variants).toEqual([])
    expect(products[1]?.variants).toEqual([])
    expect(products[2]?.variants).toEqual([
      {
        id: '3',
        title: 'Product 3',
        sku: 'SKU-3',
        price: { amount: '19.99', currencyCode: 'USD' },
      },
    ])
  })

  it.each([
    ['publish', 'visible', 'active'],
    ['publish', 'catalog', 'active'],
    ['publish', 'search', 'active'],
    ['publish', 'hidden', 'draft'],
    ['draft', 'visible', 'draft'],
    ['pending', 'visible', 'draft'],
    ['private', 'visible', 'draft'],
    ['future', 'visible', 'draft'],
    ['trash', 'visible', 'archived'],
  ])('maps status %s with visibility %s to %s', async (status, visibility, expected) => {
    route({
      '/products': listResponse([productRecord(1, { status, catalog_visibility: visibility })]),
      '/data/currencies/current': currencyResponse(),
    })
    const { products } = await listProducts()
    expect(products[0]?.status).toBe(expected)
  })

  it('decodes names and tags, strips the description, and falls back to the short one', async () => {
    route({
      '/products': listResponse([
        productRecord(1, {
          name: 'Shirts &amp; Tops',
          tags: [
            { id: 1, name: 'Sale &amp; Clearance', slug: 'sale' },
            { id: 2, name: '' },
          ],
          description: '',
          short_description: '<p>Short &amp; sweet</p>',
          images: [
            { id: 1, src: '' },
            { id: 2, src: 'https://shop.example.com/b.jpg' },
          ],
        }),
        productRecord(2, { description: '<p><img src="x.jpg"></p>', short_description: '' }),
      ]),
      '/data/currencies/current': currencyResponse(),
    })
    const { products } = await listProducts()
    expect(products[0]).toMatchObject({
      title: 'Shirts & Tops',
      tags: ['Sale & Clearance'],
      description: 'Short & sweet',
      images: ['https://shop.example.com/b.jpg'],
    })
    expect(products[0]?.variants[0]?.title).toBe('Shirts & Tops')
    expect(products[1]).not.toHaveProperty('description')
  })

  it('tolerates a draft with no name or slug and no dates', async () => {
    route({
      '/products': listResponse([
        productRecord(1, { name: '', slug: '', status: 'draft', date_modified_gmt: null }),
      ]),
      '/data/currencies/current': currencyResponse(),
    })
    const { products } = await listProducts()
    expect(products[0]).toMatchObject({ id: '1', handle: '', title: '', status: 'draft' })
    expect(products[0]).not.toHaveProperty('updatedAt')
  })

  it('drops a variable product deleted between the list and its variations', async () => {
    route({
      '/products': listResponse([
        productRecord(10, { type: 'variable', variations: [101] }),
        productRecord(2),
      ]),
      '/data/currencies/current': currencyResponse(),
      '/products/10/variations': () => invalidIdResponse(),
    })
    const { products } = await listProducts()
    expect(products.map((product) => product.id)).toEqual(['2'])
  })

  it(`reads variations for at most ${WOOCOMMERCE_VARIATION_CONCURRENCY} products at once, keeping order`, async () => {
    const ids = Array.from({ length: 10 }, (_, index) => index + 1)
    let inFlight = 0
    let peak = 0
    mockFetch.mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/data/currencies/current')) return currencyResponse()
      if (url.pathname.endsWith('/products')) {
        return listResponse(
          ids.map((id) => productRecord(id, { type: 'variable', variations: [id * 10] })),
        )
      }
      const id = Number(/\/products\/(\d+)\/variations/.exec(url.pathname)?.[1])
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 11 - id))
      inFlight -= 1
      return listResponse([variationRecord(id * 10)])
    })
    const { products } = await listProducts()
    expect(products.map((product) => product.id)).toEqual(ids.map(String))
    expect(products.map((product) => product.variants[0]?.id)).toEqual(
      ids.map((id) => String(id * 10)),
    )
    expect(peak).toBe(WOOCOMMERCE_VARIATION_CONCURRENCY)
  })

  it('throws when the body is not a list or a record lacks its id', async () => {
    route({
      '/products': jsonResponse(200, { products: [] }),
      '/data/currencies/current': currencyResponse(),
    })
    const notList = await rejectionOf(() => listProducts())
    expect(notList).toBeInstanceOf(WooCommerceApiError)
    expect((notList as Error).message).toContain('products is not a list')

    route({
      '/products': listResponse([productRecord(1, { id: 'abc' })]),
      '/data/currencies/current': currencyResponse(),
    })
    expect((await rejectionOf(() => listProducts())) as Error).toHaveProperty(
      'message',
      expect.stringContaining('products[0].id is not a record id'),
    )
  })

  it('throws when a price is not a decimal amount', async () => {
    route({
      '/products': listResponse([productRecord(1, { price: 'free' })]),
      '/data/currencies/current': currencyResponse(),
    })
    expect(((await rejectionOf(() => listProducts())) as Error).message).toContain(
      'products[0].price is not a decimal amount',
    )
  })
})

describe('store currency', () => {
  useWooTestEnv()

  it('is read once and cached across calls', async () => {
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': currencyResponse('GBP'),
    })
    await listProducts()
    const { products } = await listProducts()
    expect(products[0]?.variants[0]?.price.currencyCode).toBe('GBP')
    expect(recordedCalls().filter((call) => call.path === '/data/currencies/current')).toHaveLength(
      1,
    )
  })

  it('shares one request between concurrent calls', async () => {
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': currencyResponse(),
    })
    await Promise.all([listProducts(), listProducts(), listProducts()])
    expect(recordedCalls().filter((call) => call.path === '/data/currencies/current')).toHaveLength(
      1,
    )
  })

  it('is read again after the cache expires or for another store', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-17T15:00:00Z'), toFake: ['Date'] })
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': currencyResponse(),
    })
    await listProducts()
    vi.setSystemTime(Date.now() + WOOCOMMERCE_CURRENCY_CACHE_MS + 1)
    await listProducts()
    process.env.WOOCOMMERCE_URL = 'https://other.example.com'
    await listProducts()
    expect(recordedCalls().filter((call) => call.path === '/data/currencies/current')).toHaveLength(
      3,
    )
  })

  it('is not cached after a failure', async () => {
    let calls = 0
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': () => {
        calls += 1
        return calls === 1 ? jsonResponse(500, { code: 'boom' }) : currencyResponse()
      },
    })
    await expect(listProducts()).rejects.toBeInstanceOf(WooCommerceApiError)
    await expect(listProducts()).resolves.toBeDefined()
  })

  it('throws when the answer has no ISO 4217 code', async () => {
    route({
      '/products': listResponse([productRecord(1)]),
      '/data/currencies/current': jsonResponse(200, { code: 'dollars' }),
    })
    expect(((await rejectionOf(() => listProducts())) as Error).message).toContain(
      'no ISO 4217 code',
    )
  })
})

describe('getProduct', () => {
  useWooTestEnv()

  it('reads a product by id', async () => {
    route({
      '/products/1': jsonResponse(200, productRecord(1)),
      '/data/currencies/current': currencyResponse(),
    })
    const product = await getProduct('1')
    expect(product).toMatchObject({ id: '1', title: 'Product 1', status: 'active' })
    expect(callTo('/products/1').url.search).toBe('')
  })

  it('reads every variation of a variable product', async () => {
    route({
      '/products/10': jsonResponse(200, productRecord(10, { type: 'variable', variations: [101] })),
      '/data/currencies/current': currencyResponse(),
      '/products/10/variations': listResponse([variationRecord(101)]),
    })
    const product = await getProduct('10')
    expect(product?.variants.map((variant) => variant.id)).toEqual(['101'])
  })

  it('resolves null for a missing product', async () => {
    route({
      '/products/99': invalidIdResponse(),
      '/data/currencies/current': currencyResponse(),
    })
    await expect(getProduct('99')).resolves.toBeNull()
  })

  it('resolves null for a variation id: a variation is a variant, not a product', async () => {
    route({
      '/products/101': jsonResponse(200, productRecord(101, { type: 'variation' })),
      '/data/currencies/current': currencyResponse(),
    })
    await expect(getProduct('101')).resolves.toBeNull()
  })

  it('resolves null without a request for an id that cannot name a product', async () => {
    for (const id of ['classic-tee', '#1001', '0', '', 'gid://shopify/Product/1', '../orders/1']) {
      await expect(getProduct(id)).resolves.toBeNull()
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
