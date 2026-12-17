/**
 * Static checks of the GraphQL documents: every variable an operation uses
 * is declared and every declared variable is used, every fragment spread is
 * defined exactly once, and no interpolation leaked into a document.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import * as queries from '../queries.js'

/** Every exported document, by name. */
const DOCUMENTS: [string, string][] = Object.entries(queries).flatMap(
  ([name, value]): [string, string][] => (typeof value === 'string' ? [[name, value]] : []),
)

/**
 * Returns the names matched by a pattern's first group.
 * @param text - The text to scan.
 * @param pattern - A global pattern with one capture group.
 * @returns The names, in order.
 */
const names = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map((match) => match[1] as string)

describe('GraphQL documents', () => {
  it('exports the expected documents', () => {
    expect(DOCUMENTS.map(([name]) => name).sort()).toEqual([
      'GET_CUSTOMER',
      'GET_ORDER',
      'GET_PRODUCT',
      'LIST_ORDERS',
      'LIST_PRODUCTS',
      'ORDER_LINE_ITEMS_PAGE',
      'PRODUCT_VARIANTS_PAGE',
    ])
  })

  describe.each(DOCUMENTS)('%s', (_name, document) => {
    it('holds exactly one operation, a query', () => {
      expect(names(document, /\b(query|mutation|subscription)\s+\w+/g)).toEqual(['query'])
    })

    it('declares every variable it uses and uses every variable it declares', () => {
      const header = /query\s+\w+\s*\(([^)]*)\)/.exec(document)?.[1] ?? ''
      const declared = new Set(names(header, /\$(\w+)\s*:/g))
      const body = document.replace(header, '')
      const used = new Set(names(body, /\$(\w+)/g))
      expect([...used].sort()).toEqual([...declared].sort())
    })

    it('defines every fragment it spreads exactly once', () => {
      const defined = names(document, /fragment\s+(\w+)\s+on\s+\w+/g)
      expect(new Set(defined).size).toBe(defined.length)
      const spread = new Set(names(document, /\.\.\.(\w+)/g))
      expect([...spread].sort()).toEqual([...defined].sort())
    })

    it('has balanced braces and no leftover interpolation', () => {
      expect(document.split('{').length).toBe(document.split('}').length)
      expect(document).not.toContain('${')
      expect(document).not.toContain('undefined')
    })

    it('reads no field Shopify deprecated in favor of another', () => {
      // Product.images → media; Customer.email/phone → defaultEmailAddress/defaultPhoneNumber.
      expect(document).not.toMatch(/\bimages\s*\(/)
      if (document.includes('customer(')) {
        expect(document).not.toMatch(/^\s*(email|phone)\s*$/m)
      }
    })
  })

  it('keeps list pages small enough for the 1,000-point query cost limit', () => {
    // Shopify: a connection costs 2 + first × (cost of one node); objects cost 1.
    const productNode = 1 + (2 + queries.LIST_VARIANTS_FIRST) + 1 + (2 + queries.MEDIA_FIRST * 2)
    const productPage = 2 + queries.PRODUCT_PAGE_MAX * productNode + 1 + 1
    const orderNode = 1 + 2 + (2 + queries.LIST_LINE_ITEMS_FIRST * 3) + 1
    const orderPage = 2 + queries.ORDER_PAGE_MAX * orderNode + 1
    const lineItemPage = 1 + (2 + queries.GET_LINE_ITEMS_FIRST * 3) + 1
    const variantPage = 1 + (2 + queries.VARIANTS_PAGE_FIRST) + 1
    for (const cost of [productPage, orderPage, lineItemPage, variantPage]) {
      expect(cost).toBeLessThanOrEqual(800)
    }
  })
})
