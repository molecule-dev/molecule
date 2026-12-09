/**
 * Invoice service — line-item-based invoicing with totals/tax computation.
 *
 * @module
 */

import {
  count,
  create,
  deleteById,
  findById,
  findMany,
  getPool,
  hasPool,
  type OrderBy,
  query,
  updateById,
  type WhereCondition,
  withTransaction,
} from '@molecule/api-database'

import type { Invoice, InvoiceRow, InvoiceStatus, LineItem } from './types.js'

const TABLE = 'invoices'
const MAX_CENTS = 999999999999n
const pendingWrites = new Map<string, Promise<void>>()

type DecimalValue = { coefficient: bigint; scale: number }

/**
 * Read a JavaScript number's decimal representation without float arithmetic.
 * @param value - A finite invoice amount, quantity, or tax rate.
 * @returns Its exact decimal coefficient and scale.
 */
function decimal(value: number): DecimalValue {
  const [mantissa = '', exponent = '0'] = value.toString().split('e')
  const [integer = '0', fraction = ''] = mantissa.split('.')
  return { coefficient: BigInt(integer + fraction), scale: fraction.length - Number(exponent) }
}

/**
 * Add two decimal values after aligning their scales.
 * @param left - First decimal value.
 * @param right - Second decimal value.
 * @returns Their exact sum.
 */
function add(left: DecimalValue, right: DecimalValue): DecimalValue {
  const scale = Math.max(left.scale, right.scale)
  return {
    coefficient:
      left.coefficient * 10n ** BigInt(scale - left.scale) +
      right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  }
}

/**
 * Round an exact decimal to whole cents, with halves rounded away from zero.
 * @param value - The unrounded decimal amount.
 * @returns The signed number of cents.
 */
function cents(value: DecimalValue): bigint {
  if (value.scale <= 2) return value.coefficient * 10n ** BigInt(2 - value.scale)
  const divisor = 10n ** BigInt(value.scale - 2)
  const sign = value.coefficient < 0n ? -1n : 1n
  return sign * ((sign * value.coefficient + divisor / 2n) / divisor)
}

/**
 * Convert a cent total to the invoice's numeric wire format.
 * @param value - The value in whole cents.
 * @returns The currency amount.
 */
function money(value: bigint): number {
  if (value > MAX_CENTS) {
    throw Object.assign(new Error('Invoice amount exceeds the supported range'), {
      statusCode: 400,
      errorKey: 'invoice.invalidAmount',
    })
  }
  return Number(value) / 100
}

/** Compute subtotal/tax/total from line items + tax rate (percent 0-100). */
export function computeTotals(
  items: LineItem[],
  taxRate: number,
): { subtotal: number; tax_amount: number; total: number } {
  let sum = { coefficient: 0n, scale: 0 }
  for (const item of items) {
    const quantity = decimal(item.quantity)
    const price = decimal(item.unit_price)
    sum = add(sum, {
      coefficient: quantity.coefficient * price.coefficient,
      scale: quantity.scale + price.scale,
    })
  }
  const subtotal = cents(sum)
  const rate = decimal(taxRate)
  const tax = cents({ coefficient: subtotal * rate.coefficient, scale: rate.scale + 4 })
  return {
    subtotal: money(subtotal),
    tax_amount: money(tax),
    total: money(subtotal + tax),
  }
}

/** Convert a string, Date, or null to an ISO 8601 string, or null if absent. */
function toIso(value: string | Date | null): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** Convert a string, Date, or null to a YYYY-MM-DD date string, or null if absent. */
function toDateString(value: string | Date | null): string | null {
  const iso = toIso(value)
  if (!iso) return null
  return iso.length >= 10 ? iso.slice(0, 10) : iso
}

/**
 * Resolve an optional due date to a valid date to store.
 * @param value - A date string or timestamp supplied by the client.
 * @returns The date prefix, or null when there is no due date.
 */
function dueDate(value: string | undefined): string | null {
  if (value === undefined) return null
  const day = value.slice(0, 10)
  const stamp = new Date(`${day}T00:00:00Z`)
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
    day.startsWith('0000-') ||
    !Number.isFinite(stamp.getTime()) ||
    stamp.toISOString().slice(0, 10) !== day
  ) {
    throw Object.assign(new Error('Invoice due date is invalid'), {
      statusCode: 400,
      errorKey: 'invoice.invalidDueDate',
    })
  }
  return day
}

/** Map a raw database InvoiceRow to a normalized Invoice with ISO date strings. */
export function toInvoice(row: InvoiceRow): Invoice {
  return {
    ...row,
    // pg returns `numeric` columns as strings (precision guard); the Invoice
    // contract and every downstream math site expect numbers. Coerce here so
    // comparisons ("paid >= total") and JSON responses are numeric.
    subtotal: Number(row.subtotal),
    tax_rate: Number(row.tax_rate),
    tax_amount: Number(row.tax_amount),
    total: Number(row.total),
    amount_paid: Number(row.amount_paid),
    issue_date: toDateString(row.issue_date) ?? '',
    due_date: toDateString(row.due_date),
    paid_at: toIso(row.paid_at),
    created_at: toIso(row.created_at) ?? '',
    updated_at: toIso(row.updated_at) ?? '',
  }
}

/** Generate an invoice number like INV-2026-0001 for a user's next invoice. */
async function nextInvoiceNumber(userId: string): Promise<string> {
  const year = new Date().getUTCFullYear()
  const owner: WhereCondition = { field: 'user_id', operator: '=', value: userId }
  let sequence = 1 + (await count(TABLE, [owner]))
  for (;;) {
    const number = `INV-${year}-${String(sequence).padStart(4, '0')}`
    const existing = await findMany<InvoiceRow>(TABLE, {
      where: [owner, { field: 'number', operator: '=', value: number }],
      limit: 1,
    })
    if (!existing?.length) return number
    sequence += 1
  }
}

/**
 * Serialize an invoice write with its matching database lock when available.
 * @param key - The owner numbering or invoice record lock key.
 * @param operation - The read and mutation to run under the lock.
 * @param invoiceId - The record to lock. Omit to allocate a number for an owner.
 * @returns The completed operation's result.
 */
async function writeInvoice<T>(
  key: string,
  operation: () => Promise<T>,
  invoiceId?: string,
): Promise<T> {
  if (hasPool() && getPool().transaction) {
    const engine = await query<{ version: string }>('SELECT version() AS version').catch(
      (_error) => {
        // SQLite does not implement version(). Its write lock handles numbering.
        return undefined
      },
    )
    return withTransaction(async () => {
      const version = engine?.rows[0]?.version
      if (invoiceId !== undefined && version) {
        await query('SELECT "id" FROM "invoices" WHERE "id" = $1 FOR UPDATE', [invoiceId])
      } else if (version?.includes('PostgreSQL')) {
        await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
      } else {
        await query('UPDATE "invoices" SET "id" = "id" WHERE 1 = 0')
      }
      return operation()
    })
  }

  const previous = pendingWrites.get(key)
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  pendingWrites.set(key, pending)
  try {
    await previous
    return await operation()
  } finally {
    release()
    if (pendingWrites.get(key) === pending) pendingWrites.delete(key)
  }
}

/**
 * Normalize a pagination value to a positive database integer.
 * @param value - The requested page or size.
 * @param fallback - The resource's default.
 * @returns A safe page or size.
 */
function positivePage(value: number | undefined, fallback: number): number {
  return value && Number.isFinite(value)
    ? Math.min(2147483647, Math.max(1, Math.trunc(value)))
    : fallback
}

/** List all invoices for a user, with optional client/status filters and pagination. */
export async function listInvoicesForUser(
  userId: string,
  opts: {
    client_id?: string
    status?: InvoiceStatus
    page?: number
    limit?: number
  } = {},
): Promise<{ data: Invoice[]; total: number; page: number; limit: number }> {
  const page = positivePage(opts.page, 1)
  const limit = positivePage(opts.limit, 50)
  const where: WhereCondition[] = [{ field: 'user_id', operator: '=', value: userId }]
  if (opts.client_id) where.push({ field: 'client_id', operator: '=', value: opts.client_id })
  if (opts.status) where.push({ field: 'status', operator: '=', value: opts.status })
  const orderBy: OrderBy[] = [
    { field: 'issue_date', direction: 'desc' },
    { field: 'created_at', direction: 'desc' },
    { field: 'id', direction: 'asc' },
  ]
  const offset = (page - 1) * limit
  const [rows, total] = await Promise.all([
    findMany<InvoiceRow>(TABLE, { where, orderBy, limit, offset }),
    count(TABLE, where),
  ])
  return { data: rows.map(toInvoice), total, page, limit }
}

/** Fetch a single invoice by ID, returning null if not found or not owned by the user. */
export async function getInvoiceForUser(
  invoiceId: string,
  userId: string,
): Promise<Invoice | null> {
  const row = await findById<InvoiceRow>(TABLE, invoiceId)
  if (!row || row.user_id !== userId) return null
  return toInvoice(row)
}

/** Create a new draft invoice for a user, computing totals from line items and tax rate. */
export async function createInvoiceForUser(
  userId: string,
  data: {
    client_id: string
    items: LineItem[]
    due_date?: string
    notes?: string
    tax_rate?: number
    currency?: string
  },
): Promise<Invoice> {
  const taxRate = data.tax_rate ?? 0
  const totals = computeTotals(data.items, taxRate)
  return writeInvoice(`invoice:number:${userId}`, async () => {
    const number = await nextInvoiceNumber(userId)
    const today = new Date().toISOString().slice(0, 10)
    const result = await create<InvoiceRow>(TABLE, {
      user_id: userId,
      client_id: data.client_id,
      number,
      status: 'draft',
      items: data.items,
      subtotal: totals.subtotal,
      tax_rate: taxRate,
      tax_amount: totals.tax_amount,
      total: totals.total,
      amount_paid: 0,
      currency: data.currency ?? 'USD',
      issue_date: today,
      due_date: dueDate(data.due_date),
      paid_at: null,
      notes: data.notes ?? null,
    } as Partial<InvoiceRow>)
    return toInvoice(result.data!)
  })
}

/** Apply a partial update to a user-owned invoice, recomputing totals and marking paid_at when status becomes paid. */
export async function updateInvoiceForUser(
  invoiceId: string,
  userId: string,
  patch: Partial<{
    items: LineItem[]
    due_date: string
    notes: string
    tax_rate: number
    currency: string
    status: InvoiceStatus
  }>,
): Promise<Invoice | null> {
  return writeInvoice(
    `invoice:${invoiceId}`,
    async () => {
      const existing = await findById<InvoiceRow>(TABLE, invoiceId)
      if (!existing || existing.user_id !== userId) return null
      const updates: Record<string, unknown> = { ...patch }
      if (patch.due_date !== undefined) updates.due_date = dueDate(patch.due_date)
      if (patch.items || patch.tax_rate !== undefined) {
        const items = patch.items ?? existing.items
        // pg numerics arrive as strings — the ?? fallback must be numeric before
        // it reaches computeTotals' multiplication.
        const taxRate = patch.tax_rate ?? Number(existing.tax_rate)
        const totals = computeTotals(items, taxRate)
        updates.subtotal = totals.subtotal
        updates.tax_amount = totals.tax_amount
        updates.total = totals.total
      }
      updates.updated_at = new Date().toISOString()
      if (patch.status === 'paid' && existing.status !== 'paid') {
        updates.paid_at = updates.updated_at
        updates.amount_paid = updates.total ?? Number(existing.total)
      }
      await updateById(TABLE, invoiceId, updates as Partial<InvoiceRow>)
      const next = await findById<InvoiceRow>(TABLE, invoiceId)
      return next ? toInvoice(next) : null
    },
    invoiceId,
  )
}

/** Delete a user-owned invoice by ID, returning false if not found or not owned by the user. */
export async function deleteInvoiceForUser(invoiceId: string, userId: string): Promise<boolean> {
  const row = await findById<InvoiceRow>(TABLE, invoiceId)
  if (!row || row.user_id !== userId) return false
  await deleteById(TABLE, invoiceId)
  return true
}

/** Record a payment amount against an invoice, updating amount_paid and transitioning status to partial or paid. */
export async function recordPayment(
  invoiceId: string,
  userId: string,
  amount: number,
): Promise<Invoice | null> {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('Invoice payment must be positive'), {
      statusCode: 400,
      errorKey: 'invoice.invalidAmount',
    })
  }
  return writeInvoice(
    `invoice:${invoiceId}`,
    async () => {
      const existing = await findById<InvoiceRow>(TABLE, invoiceId)
      if (!existing || existing.user_id !== userId) return null
      // pg numerics arrive as strings — coerce before arithmetic or the addition
      // string-concats ("0.00" + 42000 → "0.0042000") and the paid check compares
      // strings lexicographically.
      const newPaid = money(cents(add(decimal(Number(existing.amount_paid)), decimal(amount))))
      const isFullyPaid = newPaid >= Number(existing.total)
      const updates: Record<string, unknown> = {
        amount_paid: newPaid,
        status: isFullyPaid ? 'paid' : 'partial',
        updated_at: new Date().toISOString(),
      }
      if (isFullyPaid) updates.paid_at = updates.updated_at
      await updateById(TABLE, invoiceId, updates as Partial<InvoiceRow>)
      const next = await findById<InvoiceRow>(TABLE, invoiceId)
      return next ? toInvoice(next) : null
    },
    invoiceId,
  )
}
