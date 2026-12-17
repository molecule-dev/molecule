/**
 * Database-backed implementation of `GiftCardsProvider`.
 *
 * Reads go through the bonded `@molecule/api-database` DataStore. Every
 * balance change is ONE parameterized conditional `UPDATE` (the guard and the
 * change in the same statement, so concurrent spends cannot both pass the
 * check) plus its ledger row, both inside `withTransaction()`. Every
 * identifier in raw SQL is a validated table name or a fixed snake_case
 * column, and every value is a `$N` parameter.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  create as insertRow,
  findById,
  findMany,
  findOne,
  query,
  withTransaction,
} from '@molecule/api-database'
import {
  type GiftCard,
  type GiftCardBalanceChange,
  GiftCardError,
  type GiftCardsProvider,
  type GiftCardStatus,
  type GiftCardTransaction,
  type GiftCardTransactionType,
  type IssuedGiftCard,
  type IssueGiftCardInput,
  normalizeCurrency,
  normalizeGiftCardCode,
  type RedeemGiftCardInput,
  type RefundGiftCardInput,
  validateAmountCents,
} from '@molecule/api-store-credit'

import {
  formatGiftCardCode,
  generateGiftCardCode,
  hashGiftCardCode,
  isGeneratedCodeFormat,
} from './codes.js'
import type { DatabaseGiftCardsConfig } from './types.js'

/** Default cards table. */
const DEFAULT_TABLE = 'gift_cards'

/** Default ledger table. */
const DEFAULT_TRANSACTIONS_TABLE = 'gift_card_transactions'

/** Default card currency. */
const DEFAULT_CURRENCY = 'USD'

/** How many fresh codes `issue()` tries when a generated code is already taken. */
const MAX_ISSUE_ATTEMPTS = 3

/** Longest accepted recipient email (RFC 5321 path limit). */
const MAX_EMAIL_LENGTH = 254

/** Longest accepted `referenceId`. */
const MAX_REFERENCE_ID_LENGTH = 255

/** Longest accepted `idempotencyKey`. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 255

/** Longest accepted metadata, as JSON text. */
const MAX_METADATA_JSON_LENGTH = 16_384

/** A table name that is safe to write into SQL text. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** A UUID in its canonical text form, any case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `local@domain.tld` with no whitespace, control or invisible characters. */
const EMAIL_PATTERN = /^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+\.[^\s@\p{Cc}\p{Cf}]+$/u

/** Control and invisible format characters, refused in stored reference ids and keys. */
const UNSAFE_TEXT_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** Ledger entry types this bond can read back. */
const TRANSACTION_TYPES: readonly GiftCardTransactionType[] = [
  'issue',
  'redeem',
  'refund',
  'adjust',
]

/** Driver error codes that mean "unique constraint violated" (Postgres, MySQL, SQLite). */
const UNIQUE_VIOLATION_CODES = new Set([
  '23505',
  'ER_DUP_ENTRY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
])

/** Driver messages that mean "unique constraint violated", for bonds that drop the code. */
const UNIQUE_VIOLATION_MESSAGE = /unique constraint|duplicate key|duplicate entry/i

/** A cards-table row as the database bonds return it. */
interface GiftCardRow {
  id: string
  code_hash: string
  code_last4: string
  initial_balance_cents: number | string | bigint
  balance_cents: number | string | bigint
  currency: string
  status: string
  recipient_email: string | null
  expires_at: string | Date | null
  metadata: string | Record<string, unknown> | null
  transaction_count: number | string | bigint
  created_at: string | Date
  updated_at: string | Date
}

/** A ledger-table row as the database bonds return it. */
interface GiftCardTransactionRow {
  id: string
  card_id: string
  type: string
  amount_cents: number | string | bigint
  balance_after_cents: number | string | bigint
  sequence_number: number | string | bigint
  reference_id: string | null
  idempotency_key: string | null
  created_at: string | Date
}

/** What a retried request must match to replay the ledger entry stored under its key. */
interface ReplayExpectation {
  /** The operation the key must have been used for. */
  type: 'redeem' | 'refund'

  /** The amount the stored entry must have moved. */
  amountCents: number

  /** The reference the stored entry must carry (`null` = none). */
  referenceId: string | null

  /** Whether the stored entry's card is the one this request names. */
  matchesCard: (row: GiftCardRow) => boolean
}

/**
 * Converts a database timestamp to ISO 8601.
 *
 * @param value - A `Date` (postgres/mysql) or ISO text (sqlite).
 * @returns The ISO 8601 string.
 */
const toIso = (value: string | Date): string => {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/**
 * Converts a stored integer (a number, or a string/BigInt for `BIGINT`) to a
 * number. Money must be exact, so anything else is a corrupt row, not a zero.
 *
 * @param value - The stored value.
 * @param column - Column name for the error message.
 * @returns The integer.
 * @throws {Error} When the value is not a safe integer.
 */
const toInteger = (value: number | string | bigint, column: string): number => {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Gift card data is corrupt: ${column} holds ${String(value)}.`)
  }
  return parsed
}

/**
 * Checks for a plain JSON object (not an array, `null`, `Date`, class instance, …).
 *
 * @param value - The candidate.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Reads stored metadata: a JSON/JSONB column comes back parsed, a TEXT column as JSON text.
 *
 * @param value - The stored value.
 * @returns The metadata object, or `undefined` when absent or not a JSON object.
 */
const parseMetadata = (value: GiftCardRow['metadata']): Record<string, unknown> | undefined => {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') return isPlainObject(value) ? value : undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : undefined
  } catch (_error) {
    // Unparseable metadata is dropped from the read; the card itself is still usable.
    return undefined
  }
}

/**
 * Derives the reported status. Expiry is a point in time, so it is checked on
 * every read rather than stored; a status value this bond never writes is
 * reported as `disabled` (fail closed: it is not spendable either).
 *
 * @param row - The card row.
 * @param now - The current time.
 * @returns The status.
 */
const cardStatus = (row: GiftCardRow, now: Date): GiftCardStatus => {
  if (row.status === 'disabled' || row.status === 'expired') return row.status
  if (
    row.expires_at !== null &&
    row.expires_at !== undefined &&
    Date.parse(toIso(row.expires_at)) <= now.getTime()
  ) {
    return 'expired'
  }
  return row.status === 'active' || row.status === 'depleted' ? row.status : 'disabled'
}

/**
 * Converts a cards-table row to a `GiftCard` (never the code or its hash).
 *
 * @param row - The row.
 * @param now - The current time, for the expiry check.
 * @returns The card.
 */
const rowToCard = (row: GiftCardRow, now: Date): GiftCard => {
  const card: GiftCard = {
    id: String(row.id),
    codeLast4: row.code_last4,
    initialBalanceCents: toInteger(row.initial_balance_cents, 'initial_balance_cents'),
    balanceCents: toInteger(row.balance_cents, 'balance_cents'),
    currency: row.currency,
    status: cardStatus(row, now),
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
  if (row.recipient_email !== null && row.recipient_email !== undefined) {
    card.recipientEmail = row.recipient_email
  }
  const metadata = parseMetadata(row.metadata)
  if (metadata !== undefined) card.metadata = metadata
  return card
}

/**
 * Converts a ledger row to a `GiftCardTransaction`.
 *
 * @param row - The row.
 * @returns The ledger entry.
 * @throws {Error} When the row holds a type this bond does not know.
 */
const rowToTransaction = (row: GiftCardTransactionRow): GiftCardTransaction => {
  const type = TRANSACTION_TYPES.find((known) => known === row.type)
  if (type === undefined) {
    throw new Error(`Gift card data is corrupt: transaction ${row.id} has type ${row.type}.`)
  }
  const transaction: GiftCardTransaction = {
    id: String(row.id),
    cardId: String(row.card_id),
    type,
    amountCents: toInteger(row.amount_cents, 'amount_cents'),
    balanceAfterCents: toInteger(row.balance_after_cents, 'balance_after_cents'),
    createdAt: toIso(row.created_at),
  }
  if (row.reference_id !== null && row.reference_id !== undefined) {
    transaction.referenceId = row.reference_id
  }
  if (row.idempotency_key !== null && row.idempotency_key !== undefined) {
    transaction.idempotencyKey = row.idempotency_key
  }
  return transaction
}

/**
 * Checks whether an error (or any error in its `cause` chain) is a unique-constraint violation.
 *
 * @param error - The caught value.
 * @returns `true` for a unique violation.
 */
const isUniqueViolation = (error: unknown): boolean => {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    const { code, errno, message } = current as {
      code?: unknown
      errno?: unknown
      message?: unknown
    }
    if (typeof code === 'string' && UNIQUE_VIOLATION_CODES.has(code)) return true
    if (errno === 1062) return true
    if (typeof message === 'string' && UNIQUE_VIOLATION_MESSAGE.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/**
 * Throws `invalid_input` unless the call got a params object.
 *
 * @param params - The call's argument.
 * @param method - Method name for the message.
 * @param required - The required field, for the message.
 * @throws {GiftCardError} `invalid_input` for anything but a plain object.
 */
const requireParams = (params: unknown, method: string, required: string): void => {
  if (!isPlainObject(params)) {
    throw new GiftCardError('invalid_input', `${method}() needs an object with ${required}.`)
  }
}

/**
 * Normalizes `expiresAt` input.
 *
 * @param value - A `Date`, a date string, `null` or `undefined`.
 * @param now - The current time.
 * @returns The expiry as a `Date`, or `null` for "never".
 * @throws {GiftCardError} `invalid_input` for an unparseable or past date.
 */
const parseExpiresAt = (value: unknown, now: Date): Date | null => {
  if (value === undefined || value === null) return null
  const date =
    value instanceof Date ? value : typeof value === 'string' ? new Date(value) : new Date(NaN)
  if (Number.isNaN(date.getTime())) {
    throw new GiftCardError('invalid_input', 'expiresAt must be a valid date.')
  }
  if (date.getTime() <= now.getTime()) {
    throw new GiftCardError('invalid_input', 'expiresAt must be in the future.')
  }
  return new Date(date.getTime())
}

/**
 * Normalizes an optional recipient email.
 *
 * @param value - The input value.
 * @returns The trimmed address, or `null` when omitted or empty.
 * @throws {GiftCardError} `invalid_input` for anything that is not an email address.
 */
const parseEmail = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null
  const email = typeof value === 'string' ? value.trim() : ''
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw new GiftCardError('invalid_input', 'recipientEmail must be an email address.')
  }
  return email
}

/**
 * Normalizes an optional `referenceId` or `idempotencyKey`.
 *
 * @param value - The input value.
 * @param field - Field name for the message.
 * @param max - Maximum length.
 * @returns The string, or `null` when omitted.
 * @throws {GiftCardError} `invalid_input` for an empty, non-string, over-long or
 *   control-character value. An empty key is refused rather than ignored: it
 *   would silently turn idempotency off.
 */
const optionalToken = (value: unknown, field: string, max: number): string | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new GiftCardError(
      'invalid_input',
      `${field} must be a non-empty string of at most ${max} characters.`,
    )
  }
  if (UNSAFE_TEXT_CHARACTERS.test(value)) {
    throw new GiftCardError('invalid_input', `${field} must not contain control characters.`)
  }
  return value
}

/**
 * Normalizes metadata input to JSON text.
 *
 * @param value - The input value.
 * @returns The JSON text, or `null` when omitted.
 * @throws {GiftCardError} `invalid_input` when not a JSON-serializable plain object or too large.
 */
const serializeMetadata = (value: unknown): string | null => {
  if (value === undefined || value === null) return null
  if (!isPlainObject(value)) {
    throw new GiftCardError('invalid_input', 'metadata must be a plain object.')
  }
  let json: string
  try {
    json = JSON.stringify(value)
  } catch (error) {
    throw new GiftCardError('invalid_input', 'metadata must be JSON-serializable.', {
      cause: error,
    })
  }
  if (json.length > MAX_METADATA_JSON_LENGTH) {
    throw new GiftCardError(
      'invalid_input',
      `metadata must be at most ${MAX_METADATA_JSON_LENGTH} characters as JSON.`,
    )
  }
  return json
}

/**
 * Validates a card id argument.
 *
 * @param value - The input value.
 * @returns The lower-case UUID, or `null` for a string that is not a UUID
 *   (no card can have it, and a Postgres `UUID` column would reject it).
 * @throws {GiftCardError} `invalid_input` when the value is not a string.
 */
const parseCardId = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    throw new GiftCardError('invalid_input', "cardId must be the gift card's id (a UUID string).")
  }
  return UUID_PATTERN.test(value) ? value.toLowerCase() : null
}

/**
 * Validates a configured table name (it is written into SQL text).
 *
 * @param value - The configured value.
 * @param name - Option name for the error message.
 * @param fallback - Default when omitted.
 * @returns The table name.
 * @throws {TypeError} When the name is not a plain SQL identifier.
 */
const configTable = (value: string | undefined, name: string, fallback: string): string => {
  if (value === undefined) return fallback
  if (!SQL_IDENTIFIER.test(value)) {
    throw new TypeError(`${name} must be letters, digits and "_" (starting with a letter or "_").`)
  }
  return value
}

/** The refusal every lookup of an unknown card or code answers with. */
const notFound = (): GiftCardError => new GiftCardError('not_found', 'Gift card not found.')

/**
 * Creates a database-backed gift-cards provider.
 *
 * @param config - Optional table names and default currency.
 * @returns A `GiftCardsProvider` backed by the bonded `@molecule/api-database`.
 * @throws {TypeError} For a table name that is not a plain SQL identifier, two
 *   equal table names, or a default currency that is not an ISO 4217 code.
 */
export const createProvider = (config: DatabaseGiftCardsConfig = {}): GiftCardsProvider => {
  const cardsTable = configTable(config.tableName, 'tableName', DEFAULT_TABLE)
  const ledgerTable = configTable(
    config.transactionsTableName,
    'transactionsTableName',
    DEFAULT_TRANSACTIONS_TABLE,
  )
  if (cardsTable.toLowerCase() === ledgerTable.toLowerCase()) {
    throw new TypeError('tableName and transactionsTableName must name different tables.')
  }
  let defaultCurrency: string
  try {
    defaultCurrency = normalizeCurrency(config.defaultCurrency ?? DEFAULT_CURRENCY)
  } catch (error) {
    throw new TypeError('defaultCurrency must be a three-letter ISO 4217 code such as "USD".', {
      cause: error,
    })
  }

  // The guard and the change are ONE statement: on Postgres/MySQL a concurrent
  // redeem waits on the row lock and then re-checks `balance_cents >= $1`
  // against the new balance, so the same money can never be spent twice.
  // `status` is assigned first because MySQL evaluates SET left to right
  // (its CASE must see the old balance); Postgres and SQLite always do.
  const redeemSql =
    `UPDATE ${cardsTable} SET ` +
    `status = CASE WHEN balance_cents = $1 THEN 'depleted' ELSE 'active' END, ` +
    `balance_cents = balance_cents - $1, ` +
    `transaction_count = transaction_count + 1, updated_at = $3 ` +
    `WHERE id = $2 AND status = 'active' AND balance_cents >= $1 ` +
    `AND (expires_at IS NULL OR expires_at > $3)`

  // A refund can only give back what was spent: the balance never rises above
  // the value the card was issued with.
  const refundSql =
    `UPDATE ${cardsTable} SET status = 'active', ` +
    `balance_cents = balance_cents + $1, ` +
    `transaction_count = transaction_count + 1, updated_at = $3 ` +
    `WHERE id = $2 AND status IN ('active', 'depleted') ` +
    `AND balance_cents + $1 <= initial_balance_cents ` +
    `AND (expires_at IS NULL OR expires_at > $3)`

  // Leaves an already-disabled card (and its updated_at) untouched.
  const disableSql =
    `UPDATE ${cardsTable} SET status = 'disabled', updated_at = $2 ` +
    `WHERE id = $1 AND status <> 'disabled'`

  /**
   * Reads the card with this code hash.
   *
   * @param codeHash - The SHA-256 of the normalized code.
   * @returns The row, or `null`.
   */
  const findCardByHash = async (codeHash: string): Promise<GiftCardRow | null> => {
    const row = await findOne<GiftCardRow>(cardsTable, [
      { field: 'code_hash', operator: '=', value: codeHash },
    ])
    return row !== null && row !== undefined && row.code_hash === codeHash ? row : null
  }

  /**
   * Reads the card with this id.
   *
   * @param id - A lower-case UUID.
   * @returns The row, or `null`.
   */
  const findCardById = async (id: string): Promise<GiftCardRow | null> => {
    return (await findById<GiftCardRow>(cardsTable, id)) ?? null
  }

  /**
   * Reads the ledger entry written under an idempotency key.
   *
   * @param key - The idempotency key.
   * @returns The row, or `null`.
   */
  const findEntryByKey = async (key: string): Promise<GiftCardTransactionRow | null> => {
    return (
      (await findOne<GiftCardTransactionRow>(ledgerTable, [
        { field: 'idempotency_key', operator: '=', value: key },
      ])) ?? null
    )
  }

  /**
   * Answers a retried request from the ledger entry its key already wrote.
   *
   * @param entry - The stored entry.
   * @param expected - What the retried request asks for.
   * @returns The card as it is now and the original entry.
   * @throws {GiftCardError} `idempotency_conflict` when the key was used for a
   *   different card, amount, reference or operation.
   */
  const replay = async (
    entry: GiftCardTransactionRow,
    expected: ReplayExpectation,
  ): Promise<GiftCardBalanceChange> => {
    const card = await findCardById(String(entry.card_id).toLowerCase())
    const sameRequest =
      card !== null &&
      expected.matchesCard(card) &&
      entry.type === expected.type &&
      toInteger(entry.amount_cents, 'amount_cents') === expected.amountCents &&
      (entry.reference_id ?? null) === expected.referenceId
    if (!sameRequest) {
      throw new GiftCardError(
        'idempotency_conflict',
        'This idempotency key was already used for a different gift card operation.',
      )
    }
    return { card: rowToCard(card, new Date()), transaction: rowToTransaction(entry) }
  }

  /**
   * Explains why a conditional balance update changed no row.
   *
   * @param type - The refused operation.
   * @param cardId - The card id.
   * @param now - The time the update ran with.
   * @returns The error to throw.
   */
  const explainRefusal = async (
    type: 'redeem' | 'refund',
    cardId: string,
    now: Date,
  ): Promise<GiftCardError> => {
    const row = await findCardById(cardId)
    if (row === null) return notFound()
    const status = cardStatus(row, now)
    if (status === 'disabled') {
      return new GiftCardError('card_disabled', 'This gift card has been disabled.')
    }
    if (status === 'expired') {
      return new GiftCardError('card_expired', 'This gift card has expired.')
    }
    return type === 'redeem'
      ? new GiftCardError(
          'insufficient_balance',
          'This gift card does not have enough balance for this amount.',
        )
      : new GiftCardError(
          'refund_exceeds_redeemed',
          'A refund cannot raise a gift card above the value it was issued with.',
        )
  }

  /**
   * Writes the ledger entry for a balance change that just succeeded, inside
   * the same transaction, and reads the card back.
   *
   * @param cardId - The card id.
   * @param type - The operation.
   * @param amountCents - The amount moved.
   * @param referenceId - The caller's reference.
   * @param idempotencyKey - The caller's idempotency key.
   * @param now - The time of the change.
   * @returns The card after the change and its entry.
   */
  const recordEntry = async (
    cardId: string,
    type: 'redeem' | 'refund',
    amountCents: number,
    referenceId: string | null,
    idempotencyKey: string | null,
    now: Date,
  ): Promise<GiftCardBalanceChange> => {
    // The UPDATE above holds this row's lock until commit, so this read is the
    // exact state the change produced.
    const row = await findCardById(cardId)
    if (row === null) throw notFound()
    const entry: GiftCardTransactionRow = {
      id: randomUUID(),
      card_id: cardId,
      type,
      amount_cents: amountCents,
      balance_after_cents: toInteger(row.balance_cents, 'balance_cents'),
      sequence_number: toInteger(row.transaction_count, 'transaction_count'),
      reference_id: referenceId,
      idempotency_key: idempotencyKey,
      created_at: now,
    }
    await insertRow(ledgerTable, { ...entry })
    return { card: rowToCard(row, now), transaction: rowToTransaction(entry) }
  }

  /**
   * Runs a balance change once per idempotency key. A key seen before replays
   * its stored result. A change that fails while a twin request with the same
   * key commits (the unique key, or the balance the twin already spent, made
   * it fail and roll back) is answered with the twin's result, exactly as a
   * later retry would be.
   *
   * @param idempotencyKey - The caller's key, or `null`.
   * @param expected - What a stored entry must match to be replayed.
   * @param change - The transactional work: the conditional update plus its entry.
   * @returns The change's result, or the replayed one.
   */
  const changeOnce = async (
    idempotencyKey: string | null,
    expected: ReplayExpectation,
    change: () => Promise<GiftCardBalanceChange>,
  ): Promise<GiftCardBalanceChange> => {
    if (idempotencyKey !== null) {
      const earlier = await findEntryByKey(idempotencyKey)
      if (earlier !== null) return replay(earlier, expected)
    }
    try {
      return await withTransaction(change)
    } catch (error) {
      if (idempotencyKey === null) throw error
      let twin: GiftCardTransactionRow | null
      try {
        twin = await findEntryByKey(idempotencyKey)
      } catch (_lookupError) {
        // The lookup failed too (e.g. the database is down): the change's own error explains more.
        throw error
      }
      if (twin === null) throw error
      return replay(twin, expected)
    }
  }

  /**
   * Decides whether a failed issue insert failed because the code is taken.
   *
   * @param error - The insert error.
   * @param codeHash - The hash that was inserted.
   * @returns `true` for a code collision.
   */
  const isCodeCollision = async (error: unknown, codeHash: string): Promise<boolean> => {
    if (isUniqueViolation(error)) return true
    try {
      // Bonds that wrap driver errors without a code: a row with this hash proves the collision.
      return (await findCardByHash(codeHash)) !== null
    } catch (_lookupError) {
      // The lookup itself failed: report the insert error.
      return false
    }
  }

  return {
    name: 'database',

    async issue(params: IssueGiftCardInput): Promise<IssuedGiftCard> {
      requireParams(params, 'issue', 'amountCents')
      const amountCents = validateAmountCents(params.amountCents)
      const currency =
        params.currency === undefined ? defaultCurrency : normalizeCurrency(params.currency)
      const recipientEmail = parseEmail(params.recipientEmail)
      const now = new Date()
      const expiresAt = parseExpiresAt(params.expiresAt, now)
      const metadata = serializeMetadata(params.metadata)

      for (let attempt = 1; attempt <= MAX_ISSUE_ATTEMPTS; attempt++) {
        const code = generateGiftCardCode()
        const card: GiftCardRow = {
          id: randomUUID(),
          code_hash: hashGiftCardCode(code),
          code_last4: code.slice(-4),
          initial_balance_cents: amountCents,
          balance_cents: amountCents,
          currency,
          status: 'active',
          recipient_email: recipientEmail,
          expires_at: expiresAt,
          metadata,
          transaction_count: 1,
          created_at: now,
          updated_at: now,
        }
        const entry: GiftCardTransactionRow = {
          id: randomUUID(),
          card_id: card.id,
          type: 'issue',
          amount_cents: amountCents,
          balance_after_cents: amountCents,
          sequence_number: 1,
          reference_id: null,
          idempotency_key: null,
          created_at: now,
        }
        try {
          await withTransaction(async () => {
            await insertRow(cardsTable, { ...card })
            await insertRow(ledgerTable, { ...entry })
          })
        } catch (error) {
          if (!(await isCodeCollision(error, card.code_hash))) throw error
          continue
        }
        return { ...rowToCard(card, now), code: formatGiftCardCode(code) }
      }

      throw new Error(
        `Could not issue a gift card with an unused code in ${MAX_ISSUE_ATTEMPTS} attempts.`,
      )
    },

    async getByCode(code: string): Promise<GiftCard | null> {
      const normalized = normalizeGiftCardCode(code)
      if (normalized === null || !isGeneratedCodeFormat(normalized)) return null
      const row = await findCardByHash(hashGiftCardCode(normalized))
      return row === null ? null : rowToCard(row, new Date())
    },

    async redeem(params: RedeemGiftCardInput): Promise<GiftCardBalanceChange> {
      requireParams(params, 'redeem', 'code and amountCents')
      const amountCents = validateAmountCents(params.amountCents)
      const referenceId = optionalToken(params.referenceId, 'referenceId', MAX_REFERENCE_ID_LENGTH)
      const idempotencyKey = optionalToken(
        params.idempotencyKey,
        'idempotencyKey',
        MAX_IDEMPOTENCY_KEY_LENGTH,
      )
      const currency = params.currency === undefined ? null : normalizeCurrency(params.currency)
      const normalized = normalizeGiftCardCode(params.code)
      if (normalized === null || !isGeneratedCodeFormat(normalized)) throw notFound()
      const codeHash = hashGiftCardCode(normalized)

      return changeOnce(
        idempotencyKey,
        {
          type: 'redeem',
          amountCents,
          referenceId,
          matchesCard: (row) =>
            row.code_hash === codeHash &&
            (currency === null || String(row.currency).toUpperCase() === currency),
        },
        async () => {
          const card = await findCardByHash(codeHash)
          if (card === null) throw notFound()
          const cardCurrency = String(card.currency).toUpperCase()
          if (currency !== null && cardCurrency !== currency) {
            throw new GiftCardError(
              'currency_mismatch',
              `This gift card is in ${cardCurrency}, not ${currency}.`,
            )
          }
          const cardId = String(card.id).toLowerCase()
          const now = new Date()
          const updated = await query(redeemSql, [amountCents, cardId, now])
          if (!updated.rowCount) throw await explainRefusal('redeem', cardId, now)
          return recordEntry(cardId, 'redeem', amountCents, referenceId, idempotencyKey, now)
        },
      )
    },

    async refund(params: RefundGiftCardInput): Promise<GiftCardBalanceChange> {
      requireParams(params, 'refund', 'cardId and amountCents')
      const amountCents = validateAmountCents(params.amountCents)
      const referenceId = optionalToken(params.referenceId, 'referenceId', MAX_REFERENCE_ID_LENGTH)
      const idempotencyKey = optionalToken(
        params.idempotencyKey,
        'idempotencyKey',
        MAX_IDEMPOTENCY_KEY_LENGTH,
      )
      const cardId = parseCardId(params.cardId)
      if (cardId === null) throw notFound()

      return changeOnce(
        idempotencyKey,
        {
          type: 'refund',
          amountCents,
          referenceId,
          matchesCard: (row) => String(row.id).toLowerCase() === cardId,
        },
        async () => {
          const now = new Date()
          const updated = await query(refundSql, [amountCents, cardId, now])
          if (!updated.rowCount) throw await explainRefusal('refund', cardId, now)
          return recordEntry(cardId, 'refund', amountCents, referenceId, idempotencyKey, now)
        },
      )
    },

    async disable(cardId: string): Promise<GiftCard> {
      const id = parseCardId(cardId)
      if (id === null) throw notFound()
      const now = new Date()
      await query(disableSql, [id, now])
      const row = await findCardById(id)
      if (row === null) throw notFound()
      return rowToCard(row, now)
    },

    async getTransactions(cardId: string): Promise<GiftCardTransaction[]> {
      const id = parseCardId(cardId)
      if (id === null) return []
      const rows = await findMany<GiftCardTransactionRow>(ledgerTable, {
        where: [{ field: 'card_id', operator: '=', value: id }],
        orderBy: [{ field: 'sequence_number', direction: 'asc' }],
      })
      return rows.map(rowToTransaction)
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: GiftCardsProvider | null = null

/**
 * Default database gift-cards provider (tables `gift_cards` and
 * `gift_card_transactions`, currency `USD`). Lazily created on first property access.
 */
export const provider: GiftCardsProvider = new Proxy({} as GiftCardsProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
