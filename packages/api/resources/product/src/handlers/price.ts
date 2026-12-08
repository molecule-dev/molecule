/**
 * Normalizes an integer price returned as text by the PostgreSQL driver.
 * @param row - A stored product or variant, if present.
 * @returns The same record with a numeric price.
 */
export function normalizePrice<T extends { price: number | null } | null>(row: T): T {
  if (row && typeof row.price === 'string') return { ...row, price: Number(row.price) }
  return row
}
