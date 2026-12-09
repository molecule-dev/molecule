import {
  create,
  type DatabasePool,
  findById,
  findMany,
  findOne,
  getPool,
  hasPool,
  query,
  updateById,
  withTransaction,
} from '@molecule/api-database'

import type { Cart, CartItemRow, CartRow } from './types.js'
import { assembleCart } from './utilities.js'

const postgresPools = new WeakMap<DatabasePool, Promise<boolean>>()

/** Detect the advisory lock support once for each bonded SQL pool. */
function isPostgres(pool: DatabasePool): Promise<boolean> {
  const cached = postgresPools.get(pool)
  if (cached) return cached
  const detected = pool.query<{ version: string }>('SELECT version() AS version').then(
    (result) => result.rows[0]?.version?.includes('PostgreSQL') ?? false,
    (error: unknown) => {
      if (error instanceof Error && /no such function: version/i.test(error.message)) return false
      postgresPools.delete(pool)
      throw error
    },
  )
  postgresPools.set(pool, detected)
  return detected
}

/** Serialize each owner's cart changes until commit, including first-cart creation. */
export async function withCartOwner<T>(owner: string, work: () => Promise<T>): Promise<T> {
  if (!hasPool() || !getPool().transaction) return work()
  const postgres = await isPostgres(getPool())
  return withTransaction(async () => {
    if (postgres) {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`cart:owner:${owner}`])
    } else {
      // Acquire SQLite's writer lock before reading the cart rows.
      await query('UPDATE "carts" SET "updatedAt" = "updatedAt" WHERE 1 = 0')
    }
    return work()
  })
}

/** Select the same existing cart when the owner has legacy duplicate rows. */
export async function findCart(owner: string): Promise<CartRow | null> {
  const where = [{ field: 'userId', operator: '=' as const, value: owner }]
  if (!hasPool()) return findOne<CartRow>('carts', where)
  const rows = await findMany<CartRow>('carts', {
    where,
    orderBy: [
      { field: 'createdAt', direction: 'asc' },
      { field: 'id', direction: 'asc' },
    ],
    limit: 1,
  })
  return rows[0] ?? null
}

/** Resolve the cart inside the owner's transaction. */
export async function requireCart(owner: string): Promise<CartRow> {
  return (await findCart(owner)) ?? (await create<CartRow>('carts', { userId: owner })).data!
}

/** Build the cart response from its persisted items. */
export async function readCart(cart: CartRow): Promise<Cart> {
  const items = await findMany<CartItemRow>('cart_items', {
    where: [{ field: 'cartId', operator: '=', value: cart.id }],
    orderBy: [
      { field: 'createdAt', direction: 'asc' },
      { field: 'id', direction: 'asc' },
    ],
  })
  return assembleCart(cart, items)
}

/** Refresh a cart and its totals after writing its fields or items. */
export async function updateCart(
  cart: CartRow,
  fields: Record<string, unknown> = {},
): Promise<Cart> {
  await updateById('carts', cart.id, { ...fields, updatedAt: new Date().toISOString() })
  const current = (await findOne<CartRow>('carts', [
    { field: 'id', operator: '=', value: cart.id },
  ]))!
  return readCart(current)
}

/** Apply an item mutation and return the updated cart while still holding its owner lock. */
export async function changeItem(
  owner: string,
  itemId: string,
  mutate: (id: string) => Promise<unknown>,
): Promise<Cart | 'cart-missing' | 'item-missing'> {
  return withCartOwner(owner, async () => {
    const cart = await findCart(owner)
    if (!cart) return 'cart-missing'
    let id = itemId
    if (hasPool()) {
      const digits = itemId
        .replace(/^urn:uuid:|^uuid:/, '')
        .replace(/^\{+|\}+$/g, '')
        .replaceAll('-', '')
      if (!/^[a-f\d]{32}$/i.test(digits)) return 'item-missing'
      id = digits
        .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5')
        .toLowerCase()
    }
    const item = await findById<CartItemRow>('cart_items', id)
    if (!item || item.cartId !== cart.id) return 'item-missing'
    await mutate(id)
    return updateCart(cart)
  })
}
