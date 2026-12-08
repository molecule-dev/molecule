import {
  findById,
  findOne,
  getPool,
  hasPool,
  query,
  type WhereCondition,
  withTransaction,
} from '@molecule/api-database'

import type { ReservationRow, StockRow } from './types.js'

interface LockedInventory {
  stock(productId: string, variantId: string | null, create?: boolean): Promise<StockRow | null>
  reservation(reservationId: string): Promise<ReservationRow | null>
}

/** Look up the default product row using SQL NULL semantics. */
export function stockWhere(productId: string, variantId: string | null): WhereCondition[] {
  return [
    { field: 'productId', operator: '=', value: productId },
    { field: 'variantId', operator: variantId === null ? 'is_null' : '=', value: variantId },
  ]
}

const store: LockedInventory = {
  stock: (productId, variantId) => findOne('inventory_stock', stockWhere(productId, variantId)),
  reservation: (reservationId) => findById('inventory_reservations', reservationId),
}

const postgres: LockedInventory = {
  async stock(productId, variantId, create) {
    if (create) {
      // Match the Python writer so both runtimes serialize creation of a missing stock row.
      const key = `inventory:stock:${JSON.stringify([productId, variantId])}`
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
    }
    const result = await query<StockRow>(
      `SELECT * FROM "inventory_stock"
       WHERE "productId" = $1 AND "variantId" IS NOT DISTINCT FROM $2 FOR UPDATE`,
      [productId, variantId],
    )
    return result.rows[0] ?? null
  },
  async reservation(reservationId) {
    const result = await query<ReservationRow>(
      'SELECT * FROM "inventory_reservations" WHERE "id" = $1 FOR UPDATE',
      [reservationId],
    )
    return result.rows[0] ?? null
  },
}

let pending: Promise<void> = Promise.resolve()

/**
 * Commit an inventory write with the corresponding reads and movement record.
 * @param write - Operation using locked stock and reservation lookups.
 * @returns The committed operation's result.
 */
export async function writeInventory<T>(
  write: (locked: LockedInventory) => Promise<T>,
): Promise<T> {
  if (hasPool() && getPool().transaction) {
    const engine = await query<{ version: string }>('SELECT version() AS version').catch(
      (_error) => {
        // SQLite does not implement version().
        return undefined
      },
    )
    return withTransaction(async () => {
      if (engine?.rows[0]?.version?.includes('PostgreSQL')) return write(postgres)
      await query('UPDATE "inventory_stock" SET "id" = "id" WHERE 1 = 0')
      return write(store)
    })
  }

  // DataStore-only consumers still serialize their writes within this process.
  const previous = pending
  let release!: () => void
  pending = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await previous
    return await write(store)
  } finally {
    release()
  }
}
