import fs from 'node:fs'
import path from 'node:path'
import * as bond from '@molecule/api-bond'
import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as roomType from '@molecule/api-resource-room-type'
import * as product from '@molecule/api-resource-product'
import * as cart from '@molecule/api-resource-cart'
import * as inventory from '@molecule/api-resource-inventory'
import * as order from '@molecule/api-resource-order'
import * as invoice from '@molecule/api-resource-invoice'
import { mountInvoiceRoutes } from '@molecule/api-resource-invoice/mount.js'
import * as payment from '@molecule/api-resource-payment'
import * as paymentMethod from '@molecule/api-resource-payment-method'

const PKG_ROOT = path.resolve(import.meta.dirname, '../../../packages/api/resources')
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const ADMIN = { userId: U1, isAdmin: true }
const USER1 = { userId: U1 }
const USER2 = { userId: U2 }

function freshDb() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  return pool
}

async function applySql(relPath) {
  const raw = fs.readFileSync(path.join(PKG_ROOT, relPath), 'utf8')
  const sql = sqlite.translateDdlToSqlite(raw.replace(/^\s*--.*$/gm, ''))
  for (const stmt of sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      await db.query(stmt)
    } catch (e) {
      if (!(/^ALTER\s+TABLE\b/i.test(stmt) && /duplicate column|already exists/i.test(e.message))) {
        throw e
      }
    }
  }
}

async function callHandler(fn, { session = null, params = {}, query = {}, body = {} } = {}) {
  const headers = {}
  const res = {
    locals: session ? { session } : {},
    code: 200,
    data: null,
    status(c) {
      this.code = c
      return this
    },
    setHeader(k, v) {
      headers[k] = v
      return this
    },
    set(m) {
      Object.assign(headers, m)
      return this
    },
    json(d) {
      this.data = d
      return this
    },
    end(d) {
      if (d !== undefined) this.data = d
      return this
    },
  }
  await fn({ params, query, body, headers: {} }, res)
  return { status: res.code, headers, data: res.data }
}

function makeMiniRouter() {
  const routes = []
  const add = (method, pattern, ...stack) => {
    const names = []
    const re = new RegExp(
      '^' +
        pattern
          .split('/')
          .map((seg) =>
            seg.startsWith(':')
              ? (names.push(seg.slice(1)), '([^/]+)')
              : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          )
          .join('/') +
        '$',
    )
    routes.push({ method, re, names, stack })
  }
  return {
    get: (p, ...s) => add('GET', p, ...s),
    post: (p, ...s) => add('POST', p, ...s),
    put: (p, ...s) => add('PUT', p, ...s),
    patch: (p, ...s) => add('PATCH', p, ...s),
    delete: (p, ...s) => add('DELETE', p, ...s),
    async dispatch(method, urlPath, { session = null, query = {}, body = {} } = {}) {
      const route = routes.find((r) => r.method === method && r.re.test(urlPath))
      if (!route) return { status: 404, headers: {}, data: { error: 'Not found' } }
      const m = route.re.exec(urlPath)
      const params = Object.fromEntries(
        route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]),
      )
      const headers = {}
      const req = { method, path: urlPath, params, query, body, headers: {} }
      const res = {
        locals: session ? { session } : {},
        code: 200,
        data: null,
        sent: false,
        status(c) {
          this.code = c
          return this
        },
        setHeader(k, v) {
          headers[k] = v
          return this
        },
        set(m2) {
          Object.assign(headers, m2)
          return this
        },
        json(d) {
          this.data = d
          this.sent = true
          return this
        },
        end(d) {
          if (d !== undefined) this.data = d
          this.sent = true
          return this
        },
      }
      const run = async (idx) => {
        if (res.sent || idx >= route.stack.length) return
        const fn = route.stack[idx]
        if (fn.length >= 3) {
          let pending
          await fn(req, res, (err) => {
            if (err) {
              res.status(err.statusCode || 500).json({
                error: err.message || String(err),
                ...(err.errorKey ? { errorKey: err.errorKey } : {}),
              })
              return
            }
            pending = run(idx + 1)
            return pending
          })
          await pending
        } else {
          try {
            await fn(req, res)
          } catch (err) {
            res.status(err.statusCode || 500).json({
              error: err.message || String(err),
              ...(err.errorKey ? { errorKey: err.errorKey } : {}),
            })
          }
        }
      }
      await run(0)
      return { status: res.code, headers, data: res.data }
    },
  }
}

async function runRoomType() {
  const pool = freshDb()
  await applySql('room-type/src/__setup__/room-types.sql')
  const trace = []
  trace.push([
    'utils',
    {
      arr1: roomType.parseStringArray('["wifi","pool",123]'),
      arr2: roomType.parseStringArray('bad'),
      arr3: roomType.parseStringArray(null),
      meta1: roomType.parseMetadata('{"floor":2}'),
      meta2: roomType.parseMetadata('[1,2]'),
      val1: roomType.validateCreateInput({}),
      val2: roomType.validateCreateInput({
        propertyId: 'p1',
        name: 'K',
        currency: 'USD',
        capacity: 0,
        baseRateCents: 100,
        totalUnits: 1,
      }),
      val3: roomType.validateCreateInput({
        propertyId: 'p1',
        name: 'K',
        currency: 'USD',
        capacity: 2,
        baseRateCents: -1,
        totalUnits: 1,
      }),
      val4: roomType.validateCreateInput({
        propertyId: 'p1',
        name: 'K',
        currency: 'USD',
        capacity: 2,
        baseRateCents: 100,
        totalUnits: -1,
      }),
      val5: roomType.validateCreateInput({
        propertyId: 'p1',
        name: 'K',
        currency: 'USD',
        capacity: 2,
        baseRateCents: 100,
        totalUnits: 0,
      }),
    },
  ])
  trace.push(['create_unauth', await callHandler(roomType.create, { body: {} })])
  trace.push(['create_nonadmin', await callHandler(roomType.create, { session: USER1, body: {} })])
  trace.push([
    'create_bad',
    await callHandler(roomType.create, { session: ADMIN, body: { propertyId: 'p1' } }),
  ])
  const r1 = await callHandler(roomType.create, {
    session: ADMIN,
    body: {
      propertyId: 'prop-1',
      name: 'Deluxe King',
      description: 'Ocean view',
      capacity: 2,
      baseRateCents: 25000,
      currency: 'USD',
      totalUnits: 10,
      amenities: ['wifi', 'pool'],
    },
  })
  trace.push(['create_ok1', r1])
  const r2 = await callHandler(roomType.create, {
    session: ADMIN,
    body: {
      propertyId: 'prop-1',
      name: 'Suite',
      capacity: 4,
      baseRateCents: 45000,
      currency: 'USD',
      totalUnits: 3,
      active: false,
    },
  })
  trace.push(['create_ok2', r2])
  const id1 = r1.data.id
  trace.push(['list_all', await callHandler(roomType.list, { query: { propertyId: 'prop-1' } })])
  trace.push([
    'list_active',
    await callHandler(roomType.list, { query: { propertyId: 'prop-1', activeOnly: 'true' } }),
  ])
  trace.push([
    'list_mincap',
    await callHandler(roomType.list, { query: { minCapacity: '3', page: '1', limit: '5' } }),
  ])
  trace.push(['read_ok', await callHandler(roomType.read, { params: { id: id1 } })])
  trace.push(['read_404', await callHandler(roomType.read, { params: { id: 'missing' } })])
  trace.push([
    'update_nonadmin',
    await callHandler(roomType.update, {
      session: USER1,
      params: { id: id1 },
      body: { capacity: 3 },
    }),
  ])
  trace.push([
    'update_bad_cap',
    await callHandler(roomType.update, {
      session: ADMIN,
      params: { id: id1 },
      body: { capacity: 0 },
    }),
  ])
  trace.push([
    'update_bad_rate',
    await callHandler(roomType.update, {
      session: ADMIN,
      params: { id: id1 },
      body: { baseRateCents: -5 },
    }),
  ])
  trace.push([
    'update_ok',
    await callHandler(roomType.update, {
      session: ADMIN,
      params: { id: id1 },
      body: { name: 'Grand King', baseRateCents: 29900, active: false },
    }),
  ])
  trace.push([
    'del_nonadmin',
    await callHandler(roomType.del, { session: USER1, params: { id: id1 } }),
  ])
  trace.push(['del_ok', await callHandler(roomType.del, { session: ADMIN, params: { id: id1 } })])
  trace.push(['del_404', await callHandler(roomType.del, { params: { id: id1 }, session: ADMIN })])
  await pool.end()
  return trace
}

async function runProduct() {
  const pool = freshDb()
  await applySql('product/src/__setup__/products.sql')
  const trace = []
  trace.push([
    'create_unauth',
    await callHandler(product.create, { body: { name: 'Widget', price: 100 } }),
  ])
  trace.push([
    'create_nonadmin',
    await callHandler(product.create, { session: USER1, body: { name: 'Widget', price: 100 } }),
  ])
  trace.push([
    'create_blank',
    await callHandler(product.create, { session: ADMIN, body: { name: '   ', price: 100 } }),
  ])
  trace.push([
    'create_bad_price',
    await callHandler(product.create, { session: ADMIN, body: { name: 'Widget', price: -10 } }),
  ])
  trace.push([
    'create_bad_inv',
    await callHandler(product.create, {
      session: ADMIN,
      body: { name: 'Widget', price: 100, inventory: -1 },
    }),
  ])
  trace.push([
    'create_bad_slug',
    await callHandler(product.create, { session: ADMIN, body: { name: '!!!', price: 100 } }),
  ])
  const p1 = await callHandler(product.create, {
    session: ADMIN,
    body: { name: '  Pro Widget ', price: 1999, sku: 'W-1', inventory: 50, status: 'active' },
  })
  const p2 = await callHandler(product.create, {
    session: ADMIN,
    body: { name: 'Pro Widget', price: 2999, status: 'draft' },
  })
  trace.push(['create_p1', p1])
  trace.push(['create_p2_dup_slug', p2])
  const id1 = p1.data.id
  trace.push(['list_all', await callHandler(product.list, { query: { page: '1', perPage: '10' } })])
  trace.push(['list_active', await callHandler(product.list, { query: { status: 'active' } })])
  trace.push(['read_ok', await callHandler(product.read, { params: { id: id1 } })])
  trace.push([
    'update_ok',
    await callHandler(product.update, {
      session: ADMIN,
      params: { id: id1 },
      body: { price: 2499, inventory: 40 },
    }),
  ])
  trace.push([
    'variant_nonadmin',
    await callHandler(product.createVariant, {
      session: USER1,
      params: { id: id1 },
      body: { name: 'Large' },
    }),
  ])
  trace.push([
    'variant_blank',
    await callHandler(product.createVariant, {
      session: ADMIN,
      params: { id: id1 },
      body: { name: ' ' },
    }),
  ])
  trace.push([
    'variant_v1',
    await callHandler(product.createVariant, {
      session: ADMIN,
      params: { id: id1 },
      body: { name: 'Large', sku: 'W-1-L', price: 2999, inventory: 10 },
    }),
  ])
  trace.push([
    'variant_v2',
    await callHandler(product.createVariant, {
      session: ADMIN,
      params: { id: id1 },
      body: { name: 'Small', inventory: 5 },
    }),
  ])
  trace.push(['list_variants', await callHandler(product.listVariants, { params: { id: id1 } })])
  trace.push(['del_ok', await callHandler(product.del, { session: ADMIN, params: { id: id1 } })])
  trace.push(['read_after_del', await callHandler(product.read, { params: { id: id1 } })])
  trace.push(['list_after_del', await callHandler(product.list, {})])
  await pool.end()
  return trace
}

async function runCart() {
  const pool = freshDb()
  await applySql('cart/src/__setup__/carts.sql')
  await applySql('cart/src/__setup__/cart_coupons.sql')
  await db.create('coupons', { code: 'SAVE15', type: 'percentage', value: 15, active: true })
  await db.create('coupons', { code: 'FLAT10', type: 'fixed', value: 10, active: true })
  await db.create('coupons', { code: 'DEAD', type: 'percentage', value: 50, active: false })
  const trace = []
  trace.push(['unauth_get', await callHandler(cart.getCart)])
  trace.push(['summary_empty', await callHandler(cart.getCartSummary, { session: USER1 })])
  trace.push(['get_initial', await callHandler(cart.getCart, { session: USER1 })])
  trace.push([
    'add_bad_fields',
    await callHandler(cart.addItem, { session: USER1, body: { productId: 'p1' } }),
  ])
  trace.push([
    'add_bad_price',
    await callHandler(cart.addItem, {
      session: USER1,
      body: { productId: 'p1', name: 'A', price: -1, quantity: 1 },
    }),
  ])
  trace.push([
    'add_bad_qty',
    await callHandler(cart.addItem, {
      session: USER1,
      body: { productId: 'p1', name: 'A', price: 10, quantity: 0 },
    }),
  ])
  const c1 = await callHandler(cart.addItem, {
    session: USER1,
    body: {
      productId: 'p1',
      name: 'Shirt',
      price: 19.995,
      quantity: 2,
      metadata: { color: 'blue' },
    },
  })
  trace.push(['add_item1', c1])
  const c2 = await callHandler(cart.addItem, {
    session: USER1,
    body: { productId: 'p1', name: 'Shirt', price: 99, quantity: 3 },
  })
  trace.push(['add_merge', c2])
  await db.query('UPDATE cart_items SET "createdAt" = $1 WHERE id = $2', [
    '2026-01-01T00:00:01.000Z',
    c1.data.items[0].id,
  ])
  const c3 = await callHandler(cart.addItem, {
    session: USER1,
    body: { productId: 'p1', variantId: 'xl', name: 'Shirt XL', price: 12.5, quantity: 1 },
  })
  trace.push(['add_variant', c3])
  const item1Id = c1.data.items[0].id
  trace.push([
    'update_qty_bad',
    await callHandler(cart.updateQuantity, {
      session: USER1,
      params: { itemId: item1Id },
      body: { quantity: 0 },
    }),
  ])
  trace.push([
    'update_qty_other_user',
    await callHandler(cart.updateQuantity, {
      session: USER2,
      params: { itemId: item1Id },
      body: { quantity: 2 },
    }),
  ])
  trace.push([
    'update_qty_ok',
    await callHandler(cart.updateQuantity, {
      session: USER1,
      params: { itemId: item1Id },
      body: { quantity: 4 },
    }),
  ])
  trace.push(['coupon_missing', await callHandler(cart.applyCoupon, { session: USER1, body: {} })])
  trace.push([
    'coupon_inactive',
    await callHandler(cart.applyCoupon, { session: USER1, body: { code: 'DEAD' } }),
  ])
  trace.push([
    'coupon_pct',
    await callHandler(cart.applyCoupon, { session: USER1, body: { code: 'SAVE15' } }),
  ])
  trace.push(['summary_with_coupon', await callHandler(cart.getCartSummary, { session: USER1 })])
  trace.push([
    'coupon_fixed',
    await callHandler(cart.applyCoupon, { session: USER1, body: { code: 'FLAT10' } }),
  ])
  trace.push(['remove_coupon', await callHandler(cart.removeCoupon, { session: USER1 })])
  trace.push([
    'remove_item',
    await callHandler(cart.removeItem, { session: USER1, params: { itemId: item1Id } }),
  ])
  trace.push([
    'remove_item_404',
    await callHandler(cart.removeItem, { session: USER1, params: { itemId: item1Id } }),
  ])
  trace.push(['clear_cart', await callHandler(cart.clearCart, { session: USER1 })])
  trace.push(['get_after_clear', await callHandler(cart.getCart, { session: USER1 })])
  await pool.end()
  return trace
}

async function runInventory() {
  const pool = freshDb()
  await applySql('inventory/src/__setup__/inventory.sql')
  const trace = []
  trace.push([
    'unauth_stock',
    await callHandler(inventory.getStock, { params: { productId: 'p1' } }),
  ])
  trace.push([
    'nonadmin_update',
    await callHandler(inventory.updateStock, {
      session: USER1,
      params: { productId: 'p1' },
      body: { type: 'set', quantity: 20 },
    }),
  ])
  trace.push([
    'bad_adj',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'bad', quantity: 5 },
    }),
  ])
  trace.push([
    'neg_qty',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'add', quantity: -1 },
    }),
  ])
  trace.push([
    'set_20',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'set', quantity: 20, reason: 'initial' },
    }),
  ])
  trace.push([
    'add_5',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'add', quantity: 5 },
    }),
  ])
  trace.push([
    'remove_10',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'remove', quantity: 10 },
    }),
  ])
  trace.push([
    'set_variant',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { variantId: 'v1', type: 'set', quantity: 5 },
    }),
  ])
  trace.push([
    'get_stock',
    await callHandler(inventory.getStock, { session: USER1, params: { productId: 'p1' } }),
  ])
  trace.push([
    'get_stock_404',
    await callHandler(inventory.getStock, { session: USER1, params: { productId: 'missing' } }),
  ])
  trace.push([
    'reserve_over',
    await callHandler(inventory.reserve, {
      session: USER1,
      params: { productId: 'p1' },
      body: { quantity: 100, orderId: 'o1' },
    }),
  ])
  const res1 = await callHandler(inventory.reserve, {
    session: USER1,
    params: { productId: 'p1' },
    body: { quantity: 10, orderId: 'o1' },
  })
  trace.push(['reserve_ok', res1])
  trace.push([
    'remove_below_res',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'remove', quantity: 8 },
    }),
  ])
  trace.push([
    'set_below_res',
    await callHandler(inventory.updateStock, {
      session: ADMIN,
      params: { productId: 'p1' },
      body: { type: 'set', quantity: 5 },
    }),
  ])
  trace.push(['alerts_default', await callHandler(inventory.getAlerts, { session: USER1 })])
  trace.push([
    'release_other_403',
    await callHandler(inventory.release, {
      session: USER2,
      params: { reservationId: res1.data.id },
    }),
  ])
  trace.push([
    'release_owner_204',
    await callHandler(inventory.release, {
      session: USER1,
      params: { reservationId: res1.data.id },
    }),
  ])
  trace.push([
    'release_404',
    await callHandler(inventory.release, {
      session: USER1,
      params: { reservationId: res1.data.id },
    }),
  ])
  const res2 = await callHandler(inventory.reserve, {
    session: USER1,
    params: { productId: 'p1' },
    body: { quantity: 4, orderId: 'o2' },
  })
  trace.push([
    'confirm_admin',
    await callHandler(inventory.confirm, {
      session: ADMIN,
      params: { reservationId: res2.data.id },
    }),
  ])
  trace.push([
    'stock_after_confirm',
    await callHandler(inventory.getStock, { session: USER1, params: { productId: 'p1' } }),
  ])
  trace.push([
    'movements',
    await callHandler(inventory.getMovements, {
      session: USER1,
      params: { productId: 'p1' },
      query: { page: '1', limit: '20' },
    }),
  ])
  trace.push([
    'bulk_update',
    await callHandler(inventory.bulkUpdate, {
      session: ADMIN,
      body: {
        adjustments: [
          { productId: 'p2', type: 'set', quantity: 12 },
          { productId: 'p2', type: 'remove', quantity: 30 },
          { productId: '', type: 'add', quantity: 5 },
        ],
      },
    }),
  ])
  await pool.end()
  return trace
}

async function runOrder() {
  const pool = freshDb()
  await applySql('order/src/__setup__/orders.sql')
  order.setOrderMerchantAuthorizer(null)
  const trace = []
  trace.push(['unauth', await callHandler(order.create, { body: {} })])
  trace.push([
    'empty_items',
    await callHandler(order.create, { session: USER1, body: { items: [] } }),
  ])
  trace.push([
    'bad_item',
    await callHandler(order.create, {
      session: USER1,
      body: { items: [{ productId: 'p1', name: 'A', price: -5, quantity: 1 }] },
    }),
  ])
  trace.push([
    'bad_amounts',
    await callHandler(order.create, {
      session: USER1,
      body: { items: [{ productId: 'p1', name: 'A', price: 10, quantity: 1 }], discount: -1 },
    }),
  ])
  const o1 = await callHandler(order.create, {
    session: USER1,
    body: {
      items: [
        { productId: 'p1', name: 'Book', price: 15.5, quantity: 2 },
        { productId: 'p2', name: 'Pen', price: 2.25, quantity: 4 },
      ],
      discount: 5,
      tax: 2.5,
      shipping: 4.5,
      shippingAddress: { line1: '1 Main', city: 'NYC', postalCode: '10001', country: 'US' },
      notes: 'Leave at door',
    },
  })
  trace.push(['create_o1', o1])
  trace.push([
    'read_owner',
    await callHandler(order.read, { session: USER1, params: { id: o1.data.id } }),
  ])
  trace.push([
    'read_other_403',
    await callHandler(order.read, { session: USER2, params: { id: o1.data.id } }),
  ])
  trace.push([
    'status_no_merchant_403',
    await callHandler(order.updateStatus, {
      session: USER1,
      params: { id: o1.data.id },
      body: { status: 'confirmed' },
    }),
  ])
  trace.push([
    'cancel_buyer_ok',
    await callHandler(order.cancel, {
      session: USER1,
      params: { id: o1.data.id },
      body: { reason: 'changed mind' },
    }),
  ])
  trace.push([
    'history_o1',
    await callHandler(order.getHistory, { session: USER1, params: { id: o1.data.id } }),
  ])

  order.setOrderMerchantAuthorizer((_row, uid) => uid === U2)
  const o2 = await callHandler(order.create, {
    session: USER1,
    body: { items: [{ productId: 'p1', name: 'Lamp', price: 50, quantity: 1 }] },
  })
  const id2 = o2.data.id
  trace.push([
    'confirm_ok',
    await callHandler(order.updateStatus, {
      session: USER2,
      params: { id: id2 },
      body: { status: 'confirmed' },
    }),
  ])
  trace.push([
    'jump_409',
    await callHandler(order.updateStatus, {
      session: USER2,
      params: { id: id2 },
      body: { status: 'delivered' },
    }),
  ])
  trace.push([
    'process_ok',
    await callHandler(order.updateStatus, {
      session: USER2,
      params: { id: id2 },
      body: { status: 'processing' },
    }),
  ])
  trace.push([
    'ship_ok',
    await callHandler(order.updateStatus, {
      session: USER2,
      params: { id: id2 },
      body: { status: 'shipped', metadata: { carrier: 'ups' } },
    }),
  ])
  trace.push([
    'cancel_shipped_409',
    await callHandler(order.cancel, { session: USER2, params: { id: id2 } }),
  ])
  trace.push([
    'deliver_ok',
    await callHandler(order.updateStatus, {
      session: USER2,
      params: { id: id2 },
      body: { status: 'delivered' },
    }),
  ])
  trace.push([
    'refund_bad_amt',
    await callHandler(order.refund, { session: USER2, params: { id: id2 }, body: { amount: 999 } }),
  ])
  trace.push([
    'refund_partial',
    await callHandler(order.refund, {
      session: USER2,
      params: { id: id2 },
      body: { amount: 25, reason: 'partial' },
    }),
  ])
  trace.push([
    'list_user1',
    await callHandler(order.list, { session: USER1, query: { page: '1', limit: '10' } }),
  ])

  // Server-side catalog re-pricing
  await applySql('product/src/__setup__/products.sql')
  const prod = (
    await db.create('products', {
      name: 'Hat',
      slug: 'hat',
      price: 42,
      currency: 'USD',
      status: 'active',
    })
  ).data
  const vari = (
    await db.create('product_variants', { productId: prod.id, name: 'Gold', price: 65 })
  ).data
  trace.push([
    'create_catalog_reprice',
    await callHandler(order.create, {
      session: USER1,
      body: {
        items: [
          { productId: prod.id, name: 'Hat', price: 0.01, quantity: 1 },
          { productId: prod.id, variantId: vari.id, name: 'Hat Gold', price: 0.01, quantity: 2 },
        ],
      },
    }),
  ])
  trace.push([
    'create_catalog_unknown',
    await callHandler(order.create, {
      session: USER1,
      body: {
        items: [
          {
            productId: '99999999-9999-4999-8999-999999999999',
            name: 'Ghost',
            price: 1,
            quantity: 1,
          },
        ],
      },
    }),
  ])
  order.setOrderMerchantAuthorizer(null)
  await pool.end()
  return trace
}

async function runInvoice() {
  const pool = freshDb()
  await applySql('invoice/src/__setup__/invoices.sql')
  const router = makeMiniRouter()
  mountInvoiceRoutes(router)
  const trace = []
  trace.push([
    'totals',
    invoice.computeTotals(
      [
        { description: 'Dev', quantity: 10, unit_price: 250 },
        { description: 'QA', quantity: 3, unit_price: 33.335 },
      ],
      8.5,
    ),
  ])
  trace.push(['unauth_list', await router.dispatch('GET', '/')])
  trace.push([
    'create_invalid',
    await router.dispatch('POST', '/', { session: USER1, body: { client_id: '', items: [] } }),
  ])
  const inv1 = await router.dispatch('POST', '/', {
    session: USER1,
    body: {
      client_id: 'acme',
      items: [{ description: 'Consulting', quantity: 10, unit_price: 250 }],
      tax_rate: 8.5,
      due_date: '2026-12-31',
      notes: 'Net 30',
    },
  })
  trace.push(['create_ok1', inv1])
  trace.push([
    'create_bad_due',
    await router.dispatch('POST', '/', {
      session: USER1,
      body: {
        client_id: 'acme',
        items: [{ description: 'Work', quantity: 1, unit_price: 100 }],
        due_date: '2026-02-30',
      },
    }),
  ])
  const inv2 = await router.dispatch('POST', '/', {
    session: USER1,
    body: { client_id: 'beta', items: [{ description: 'Support', quantity: 2, unit_price: 50 }] },
  })
  trace.push(['create_ok2', inv2])
  const id1 = inv1.data.id
  trace.push([
    'list_user1',
    await router.dispatch('GET', '/', { session: USER1, query: { client_id: 'acme' } }),
  ])
  trace.push(['read_other_404', await router.dispatch('GET', `/${id1}`, { session: USER2 })])
  trace.push([
    'update_sent',
    await router.dispatch('PUT', `/${id1}`, {
      session: USER1,
      body: { status: 'sent', tax_rate: 10 },
    }),
  ])
  trace.push([
    'pay_bad',
    await router.dispatch('POST', `/${id1}/payment`, { session: USER1, body: { amount: 0 } }),
  ])
  trace.push([
    'pay_partial',
    await router.dispatch('POST', `/${id1}/payment`, { session: USER1, body: { amount: 1000 } }),
  ])
  trace.push([
    'pay_full',
    await router.dispatch('POST', `/${id1}/payment`, { session: USER1, body: { amount: 1750 } }),
  ])
  trace.push([
    'mark_paid_put',
    await router.dispatch('PUT', `/${inv2.data.id}`, { session: USER1, body: { status: 'paid' } }),
  ])
  trace.push(['delete_ok', await router.dispatch('DELETE', `/${inv2.data.id}`, { session: USER1 })])
  trace.push([
    'read_after_del',
    await router.dispatch('GET', `/${inv2.data.id}`, { session: USER1 }),
  ])
  await pool.end()
  return trace
}

async function runPayment() {
  const pool = freshDb()
  await applySql('payment/src/__setup__/payments.sql')
  const trace = []
  payment.planService.registerPlans({
    proMonthly: {
      planKey: 'proMonthly',
      platformKey: 'stripe',
      platformProductId: 'prod_pro',
      platformPriceIds: ['price_pro_m'],
      alias: 'monthly',
      period: 'month',
      price: '$19',
      title: 'Pro',
      description: 'Pro tier',
      capabilities: { premium: true },
    },
    customWeird: {
      planKey: 'customWeird',
      platformKey: 'stripe',
      platformProductId: 'prod_weird',
      alias: 'weekly',
      period: 'week',
      price: '$1',
      title: 'W',
      description: 'D',
      capabilities: { premium: false },
    },
  })
  trace.push([
    'plans_lookup',
    {
      defaultKey: payment.planService.getDefaultPlan()?.planKey,
      byKey: payment.planService.findPlan('proMonthly'),
      byProd: payment.planService.findPlanByProductId('prod_pro')?.planKey,
      byPrice: payment.planService.findPlanByProductId('price_pro_m')?.planKey,
      weird: payment.planService.findPlan('customWeird'),
      missing: payment.planService.findPlanByProductId('nope'),
      periodEmpty: payment.getPeriodTime(''),
      resource: {
        name: payment.resource.name,
        tableName: payment.resource.tableName,
        required: payment.resource.schema.required,
      },
    },
  ])
  await payment.paymentRecordService.store({
    userId: U1,
    platformKey: 'stripe',
    transactionId: 'tx_100',
    productId: 'prod_pro',
    data: { customerId: 'cus_abc' },
    receipt: 'rcpt_1',
  })
  let conflict = null
  try {
    await payment.paymentRecordService.store({
      userId: U2,
      platformKey: 'stripe',
      transactionId: 'tx_100',
      productId: 'prod_pro',
    })
  } catch (e) {
    conflict = {
      name: e.name,
      platformKey: e.platformKey,
      transactionId: e.transactionId,
      message: e.message,
    }
  }
  trace.push(['conflict', conflict])
  trace.push(['find_tx', await payment.paymentRecordService.findByTransaction('stripe', 'tx_100')])
  trace.push([
    'find_customer',
    await payment.paymentRecordService.findByCustomerData('stripe', 'customerId', 'cus_abc'),
  ])
  trace.push(['find_user', await payment.paymentRecordService.findByUserId(U1, 'stripe')])
  await payment.paymentRecordService.deleteByUserId(U1)
  trace.push(['after_delete', await payment.paymentRecordService.findByUserId(U1, 'stripe')])
  await pool.end()
  return trace
}

async function runPaymentMethod() {
  const pool = freshDb()
  await applySql('payment-method/src/__setup__/payment_method_customers.sql')
  await applySql('payment-method/src/__setup__/payment_methods.sql')
  const trace = []
  bond.unbond('payments', 'stripe')
  trace.push([
    'no_provider',
    await callHandler(paymentMethod.requestHandlerMap.createSetupIntent, { session: USER1 }),
  ])

  const detached = []
  const pms = {
    pm_1: {
      id: 'pm_1',
      customerId: 'cus_u1',
      brand: 'visa',
      last4: '4242',
      expMonth: 12,
      expYear: 2030,
    },
    pm_2: {
      id: 'pm_2',
      customerId: 'cus_u1',
      brand: 'mastercard',
      last4: '5555',
      expMonth: 6,
      expYear: 2029,
    },
  }
  bond.bond('payments', 'stripe', {
    async createSetupIntent({ customerId }) {
      const cid = customerId || 'cus_u1'
      return { id: 'seti_1', clientSecret: 'seti_1_secret', customerId: cid }
    },
    async getPaymentMethod(id) {
      return pms[id] || null
    },
    async detachPaymentMethod(id) {
      detached.push(id)
      return true
    },
  })

  trace.push(['unauth_list', await callHandler(paymentMethod.requestHandlerMap.listPaymentMethods)])
  trace.push([
    'setup_intent_1',
    await callHandler(paymentMethod.requestHandlerMap.createSetupIntent, { session: USER1 }),
  ])
  trace.push([
    'setup_intent_2',
    await callHandler(paymentMethod.requestHandlerMap.createSetupIntent, { session: USER1 }),
  ])
  const pm1 = await paymentMethod.attachPaymentMethod(U1, 'pm_1')
  const pm1Again = await paymentMethod.attachPaymentMethod(U1, 'pm_1')
  const pm2 = await paymentMethod.attachPaymentMethod(U1, 'pm_2')
  let crossAttach = null
  try {
    await paymentMethod.attachPaymentMethod(U2, 'pm_1')
  } catch (e) {
    crossAttach = { statusCode: e.statusCode, errorKey: e.errorKey }
  }
  trace.push(['attached', { pm1, pm1Idempotent: pm1.id === pm1Again.id, pm2, crossAttach }])
  trace.push([
    'list',
    await callHandler(paymentMethod.requestHandlerMap.listPaymentMethods, { session: USER1 }),
  ])
  trace.push([
    'set_default_other',
    await callHandler(paymentMethod.requestHandlerMap.setDefaultPaymentMethod, {
      session: USER2,
      params: { id: pm2.id },
    }),
  ])
  trace.push([
    'set_default_ok',
    await callHandler(paymentMethod.requestHandlerMap.setDefaultPaymentMethod, {
      session: USER1,
      params: { id: pm2.id },
    }),
  ])
  trace.push([
    'list_after_default',
    await callHandler(paymentMethod.requestHandlerMap.listPaymentMethods, { session: USER1 }),
  ])
  trace.push([
    'delete_other',
    await callHandler(paymentMethod.requestHandlerMap.deletePaymentMethod, {
      session: USER2,
      params: { id: pm1.id },
    }),
  ])
  trace.push([
    'delete_ok',
    await callHandler(paymentMethod.requestHandlerMap.deletePaymentMethod, {
      session: USER1,
      params: { id: pm1.id },
    }),
  ])
  trace.push(['detached', detached])
  trace.push([
    'list_after_del',
    await callHandler(paymentMethod.requestHandlerMap.listPaymentMethods, { session: USER1 }),
  ])
  bond.unbond('payments', 'stripe')
  await pool.end()
  return trace
}

const results = {
  room_type: await runRoomType(),
  product: await runProduct(),
  cart: await runCart(),
  inventory: await runInventory(),
  order: await runOrder(),
  invoice: await runInvoice(),
  payment: await runPayment(),
  payment_method: await runPaymentMethod(),
}
console.log(JSON.stringify(results))
