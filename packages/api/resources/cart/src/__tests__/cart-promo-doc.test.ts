/**
 * Regression test: `@molecule/api-resource-cart` documents separating discount
 * preview from authoritative checkout pricing, once-per-order promo consumption
 * under contention, and app-owned coupon storage.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const PACKAGE = join(__dirname, '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

describe('@molecule/api-resource-cart promo and checkout pricing docs', () => {
  it('documents preview vs checkout pricing, once-per-order redemption, and app-owned storage', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('preview')
    expect(doc).toContain('coupon_redemptions')
    expect(doc).toContain('UNIQUE(coupon_id, order_id)')
    expect(doc).toContain('cart_coupons.sql')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates cart promo guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('coupon_redemptions')
    expect(readme).toContain('UNIQUE(coupon_id, order_id)')
  })
})
