/**
 * Database-backed implementation of `ReferralProvider`.
 *
 * Reads and inserts go through the bonded `@molecule/api-database` DataStore;
 * every state change that must not race (using a code, each status move) is
 * one conditional parameterized `UPDATE … WHERE <still allowed>` through
 * `query()`, whose `rowCount` says whether it happened. Every identifier in
 * raw SQL is a validated table name or a fixed snake_case column, and every
 * value is a `$N` parameter.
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
  type QueryResult,
  withTransaction,
} from '@molecule/api-database'
import {
  type AttributeSignupInput,
  type CreateReferralCodeInput,
  getReferralCodeUnavailableReason,
  MAX_REFERRAL_CODE_LENGTH,
  normalizeReferralCode,
  type ReferralAttribution,
  type ReferralCode,
  ReferralError,
  type ReferralErrorCode,
  type ReferralProvider,
  type ReferralReward,
  type ReferralStats,
  type ReferralStatus,
  validateReferralCode,
} from '@molecule/api-referral'

import { generateReferralCode } from './codes.js'
import type { DatabaseReferralConfig } from './types.js'

/** Default codes table. */
const DEFAULT_CODES_TABLE = 'referral_codes'

/** Default attributions table. */
const DEFAULT_ATTRIBUTIONS_TABLE = 'referral_attributions'

/** Default generated-code length. */
const DEFAULT_CODE_LENGTH = 8

/** Shortest configurable generated-code length (32^6 ≈ 1 billion codes). */
const MIN_GENERATED_CODE_LENGTH = 6

/** Default number of generated codes tried before giving up. */
const DEFAULT_MAX_ATTEMPTS = 5

/** Default reward currency. */
const DEFAULT_CURRENCY = 'USD'

/** Most codes `listCodes()` returns for one user. */
export const MAX_LISTED_CODES = 100

/** Largest `maxUses` (the column is a 32-bit `INTEGER`). */
const MAX_USES_LIMIT = 2_147_483_647

/** Longest accepted user id (the columns are `VARCHAR(255)`). */
const MAX_USER_ID_LENGTH = 255

/** Longest accepted metadata, as JSON text. */
const MAX_METADATA_JSON_LENGTH = 16_384

/** A table name that is safe to write into SQL text. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** An ISO 4217 currency code, any case. */
const CURRENCY_CODE = /^[A-Za-z]{3}$/

/** A UUID (attribution and code ids are always UUIDs; Postgres rejects anything else in a UUID column). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Every status a stored row may hold. */
const STATUSES: ReadonlySet<string> = new Set<ReferralStatus>([
  'pending',
  'qualified',
  'rewarded',
  'rejected',
])

/** Driver error codes that mean "unique constraint violated" (Postgres, MySQL, SQLite). */
const UNIQUE_VIOLATION_CODES = new Set([
  '23505',
  'ER_DUP_ENTRY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
])

/** Driver messages that mean "unique constraint violated", for bonds that drop the code. */
const UNIQUE_VIOLATION_MESSAGE = /unique constraint|duplicate key|duplicate entry/i

/** User-safe messages for codes that cannot attribute a signup. */
const UNAVAILABLE_MESSAGES: Record<'code_inactive' | 'code_expired' | 'code_exhausted', string> = {
  code_inactive: 'This referral code is no longer active.',
  code_expired: 'This referral code has expired.',
  code_exhausted: 'This referral code has reached its use limit.',
}

/** A codes-table row as the database bonds return it. */
interface CodeRow {
  id: string
  user_id: string
  code: string
  active: boolean | number | string
  max_uses: number | string | bigint | null
  uses: number | string | bigint
  expires_at: string | Date | null
  metadata: string | Record<string, unknown> | null
  created_at: string | Date
}

/** An attributions-table row as the database bonds return it. */
interface AttributionRow {
  id: string
  code_id: string
  referrer_id: string
  referee_id: string
  status: string
  reward_amount_cents: number | string | bigint | null
  reward_currency: string | null
  created_at: string | Date
  updated_at: string | Date
}

/** The aggregate row `getStats()` reads. */
interface StatsRow {
  total: number | string | bigint | null
  qualified: number | string | bigint | null
  rewarded: number | string | bigint | null
  reward_cents: number | string | bigint | null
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
 * Converts a database boolean (`true`, `1`, `'t'`, …) to a JS boolean.
 *
 * @param value - The stored value.
 * @returns The boolean.
 */
const toBoolean = (value: boolean | number | string): boolean => {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true'
}

/**
 * Converts a database number (a number, or a string/BigInt for `BIGINT`,
 * `COUNT` and `SUM`) to a number.
 *
 * @param value - The stored value.
 * @returns The number (0 when `NULL` or unreadable).
 */
const toCount = (value: number | string | bigint | null | undefined): number => {
  if (value === null || value === undefined) return 0
  const count = Number(value)
  return Number.isFinite(count) ? count : 0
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
const parseMetadata = (value: CodeRow['metadata']): Record<string, unknown> | undefined => {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') return isPlainObject(value) ? value : undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : undefined
  } catch (_error) {
    // Unparseable metadata is dropped from the read; the code itself still works.
    return undefined
  }
}

/**
 * Converts a codes-table row to a `ReferralCode`.
 *
 * @param row - The row.
 * @returns The code.
 */
const rowToCode = (row: CodeRow): ReferralCode => {
  const code: ReferralCode = {
    id: String(row.id),
    userId: String(row.user_id),
    code: row.code,
    active: toBoolean(row.active),
    maxUses: row.max_uses === null || row.max_uses === undefined ? null : toCount(row.max_uses),
    uses: toCount(row.uses),
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  }
  const metadata = parseMetadata(row.metadata)
  if (metadata !== undefined) code.metadata = metadata
  return code
}

/**
 * Converts an attributions-table row to a `ReferralAttribution`. A status
 * this bond never writes (a row edited by hand) reads as `rejected`, so it
 * earns nothing and can move nowhere.
 *
 * @param row - The row.
 * @returns The attribution.
 */
const rowToAttribution = (row: AttributionRow): ReferralAttribution => {
  const attribution: ReferralAttribution = {
    id: String(row.id),
    codeId: String(row.code_id),
    referrerId: String(row.referrer_id),
    refereeId: String(row.referee_id),
    status: STATUSES.has(row.status) ? (row.status as ReferralStatus) : 'rejected',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
  if (row.reward_amount_cents !== null && row.reward_amount_cents !== undefined) {
    attribution.rewardAmountCents = toCount(row.reward_amount_cents)
  }
  if (row.reward_currency !== null && row.reward_currency !== undefined) {
    attribution.rewardCurrency = row.reward_currency
  }
  return attribution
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
 * Validates a user id (an owner, referrer or referee).
 *
 * @param value - The input value.
 * @param field - Field name for the error message.
 * @returns The id, unchanged.
 * @throws {ReferralError} `invalid_input` for a non-string, blank or over-long id.
 */
const requireUserId = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ReferralError('invalid_input', `${field} must be a non-empty user id.`)
  }
  if (value.length > MAX_USER_ID_LENGTH) {
    throw new ReferralError(
      'invalid_input',
      `${field} must be at most ${MAX_USER_ID_LENGTH} characters.`,
    )
  }
  return value
}

/**
 * Normalizes `expiresAt` input.
 *
 * @param value - A `Date`, a date string, `null` or `undefined`.
 * @param now - The current time.
 * @returns The expiry as a `Date`, or `null` for "never".
 * @throws {ReferralError} `invalid_input` for an unparseable or past date.
 */
const parseExpiresAt = (value: unknown, now: Date): Date | null => {
  if (value === undefined || value === null) return null
  const date =
    value instanceof Date ? value : typeof value === 'string' ? new Date(value) : new Date(NaN)
  if (Number.isNaN(date.getTime())) {
    throw new ReferralError('invalid_input', 'expiresAt must be a valid date.')
  }
  if (date.getTime() <= now.getTime()) {
    throw new ReferralError('invalid_input', 'expiresAt must be in the future.')
  }
  return new Date(date.getTime())
}

/**
 * Normalizes `maxUses` input.
 *
 * @param value - The input value.
 * @returns The limit, or `null` for "no limit".
 * @throws {ReferralError} `invalid_input` for anything but a positive integer in range.
 */
const parseMaxUses = (value: unknown): number | null => {
  if (value === undefined || value === null) return null
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_USES_LIMIT
  ) {
    throw new ReferralError(
      'invalid_input',
      `maxUses must be a whole number from 1 to ${MAX_USES_LIMIT}. Omit it for no limit.`,
    )
  }
  return value
}

/**
 * Normalizes metadata input to JSON text.
 *
 * @param value - The input value.
 * @returns The JSON text, or `null` when omitted.
 * @throws {ReferralError} `invalid_input` when not a JSON-serializable plain object or too large.
 */
const serializeMetadata = (value: unknown): string | null => {
  if (value === undefined || value === null) return null
  if (!isPlainObject(value)) {
    throw new ReferralError('invalid_input', 'metadata must be a plain object.')
  }
  let json: string
  try {
    json = JSON.stringify(value)
  } catch (error) {
    throw new ReferralError('invalid_input', 'metadata must be JSON-serializable.', {
      cause: error,
    })
  }
  if (json.length > MAX_METADATA_JSON_LENGTH) {
    throw new ReferralError(
      'invalid_input',
      `metadata must be at most ${MAX_METADATA_JSON_LENGTH} characters as JSON.`,
    )
  }
  return json
}

/**
 * Normalizes reward input.
 *
 * @param value - The input value.
 * @param defaultCurrency - Currency for a reward without one.
 * @returns The amount and currency columns (both `null` without a reward).
 * @throws {ReferralError} `invalid_input` for a bad amount or currency.
 */
const parseReward = (
  value: unknown,
  defaultCurrency: string,
): { amountCents: number | null; currency: string | null } => {
  if (value === undefined || value === null) return { amountCents: null, currency: null }
  if (!isPlainObject(value)) {
    throw new ReferralError('invalid_input', 'reward must be an object with amountCents.')
  }
  const { amountCents, currency } = value as { amountCents?: unknown; currency?: unknown }
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new ReferralError(
      'invalid_input',
      'reward.amountCents must be a whole, non-negative number of cents.',
    )
  }
  if (currency === undefined || currency === null || currency === '') {
    return { amountCents, currency: defaultCurrency }
  }
  if (typeof currency !== 'string' || !CURRENCY_CODE.test(currency)) {
    throw new ReferralError(
      'invalid_input',
      'reward.currency must be a 3-letter ISO 4217 code such as "USD".',
    )
  }
  return { amountCents, currency: currency.toUpperCase() }
}

/**
 * Validates a configured integer option.
 *
 * @param value - The configured value.
 * @param name - Option name for the error message.
 * @param fallback - Default when omitted.
 * @param min - Lowest allowed value.
 * @param max - Highest allowed value.
 * @returns The value.
 * @throws {RangeError} When the value is not an integer in range.
 */
const configInteger = (
  value: number | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, got ${value}.`)
  }
  return value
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

/**
 * Validates the configured default currency.
 *
 * @param value - The configured value.
 * @returns The upper-case currency.
 * @throws {TypeError} When it is not a 3-letter code.
 */
const configCurrency = (value: string | undefined): string => {
  if (value === undefined) return DEFAULT_CURRENCY
  if (!CURRENCY_CODE.test(value)) {
    throw new TypeError('defaultCurrency must be a 3-letter ISO 4217 code such as "USD".')
  }
  return value.toUpperCase()
}

/**
 * Builds the error for a code that cannot attribute a signup.
 *
 * @param reason - Why the code is unusable.
 * @returns The error.
 */
const unavailableError = (
  reason: Extract<ReferralErrorCode, 'code_inactive' | 'code_expired' | 'code_exhausted'>,
): ReferralError => new ReferralError(reason, UNAVAILABLE_MESSAGES[reason])

/**
 * Builds the error for an unknown code.
 *
 * @returns The error.
 */
const codeNotFound = (): ReferralError =>
  new ReferralError('code_not_found', 'This referral code does not exist.')

/**
 * Builds the error for a referee who was already referred.
 *
 * @param cause - The underlying error, when there is one.
 * @returns The error.
 */
const alreadyAttributed = (cause?: unknown): ReferralError =>
  new ReferralError(
    'already_attributed',
    'This account was already referred.',
    cause === undefined ? undefined : { cause },
  )

/**
 * Builds the error for an unknown attribution.
 *
 * @returns The error.
 */
const attributionNotFound = (): ReferralError =>
  new ReferralError('attribution_not_found', 'Referral not found.')

/**
 * Creates a database-backed referral provider.
 *
 * @param config - Optional table names, code length, retries and default currency.
 * @returns A `ReferralProvider` backed by the bonded `@molecule/api-database`.
 * @throws {RangeError} For an out-of-range `codeLength` or `maxAttempts`.
 * @throws {TypeError} For a table name that is not a plain SQL identifier, or a bad `defaultCurrency`.
 */
export const createProvider = (config: DatabaseReferralConfig = {}): ReferralProvider => {
  const codesTable = configTable(config.codesTableName, 'codesTableName', DEFAULT_CODES_TABLE)
  const attributionsTable = configTable(
    config.attributionsTableName,
    'attributionsTableName',
    DEFAULT_ATTRIBUTIONS_TABLE,
  )
  const codeLength = configInteger(
    config.codeLength,
    'codeLength',
    DEFAULT_CODE_LENGTH,
    MIN_GENERATED_CODE_LENGTH,
    MAX_REFERRAL_CODE_LENGTH,
  )
  const maxAttempts = configInteger(config.maxAttempts, 'maxAttempts', DEFAULT_MAX_ATTEMPTS, 1, 20)
  const defaultCurrency = configCurrency(config.defaultCurrency)

  // Counts one use only while the code is active, unexpired and under its
  // limit AT THIS INSTANT: concurrent signups can never push `uses` past
  // `max_uses`, and a code switched off mid-request is not used.
  const useCodeSql =
    `UPDATE ${codesTable} SET uses = uses + 1 ` +
    `WHERE id = $1 AND active = $2 AND (max_uses IS NULL OR uses < max_uses) ` +
    `AND (expires_at IS NULL OR expires_at > $3)`

  // Each status move names the status it moves FROM, so of two concurrent
  // calls exactly one changes the row (rowCount 1) and the other sees 0.
  const qualifySql =
    `UPDATE ${attributionsTable} SET status = $2, reward_amount_cents = $3, ` +
    `reward_currency = $4, updated_at = $5 WHERE id = $1 AND status = $6`
  const rewardSql = `UPDATE ${attributionsTable} SET status = $2, updated_at = $3 WHERE id = $1 AND status = $4`
  const rejectSql =
    `UPDATE ${attributionsTable} SET status = $2, updated_at = $3 ` +
    `WHERE id = $1 AND status IN ($4, $5)`

  const statsSql =
    `SELECT COUNT(*) AS total, ` +
    `SUM(CASE WHEN status IN ($2, $3) THEN 1 ELSE 0 END) AS qualified, ` +
    `SUM(CASE WHEN status = $3 THEN 1 ELSE 0 END) AS rewarded, ` +
    `SUM(CASE WHEN status = $3 THEN COALESCE(reward_amount_cents, 0) ELSE 0 END) AS reward_cents ` +
    `FROM ${attributionsTable} WHERE referrer_id = $1 AND status <> $4`

  /**
   * Reads the code row with exactly this (normalized) code. Codes are stored
   * upper case, so the exact check only guards against a hand-written row.
   *
   * @param code - A normalized code.
   * @returns The row, or `null`.
   */
  const findCodeRow = async (code: string): Promise<CodeRow | null> => {
    const row = await findOne<CodeRow>(codesTable, [{ field: 'code', operator: '=', value: code }])
    return row !== null && row !== undefined && row.code === code ? row : null
  }

  /**
   * Reads the attribution row of a referee. The exact check keeps ids
   * case-sensitive on databases whose text comparison ignores case.
   *
   * @param refereeId - The referee's id.
   * @returns The row, or `null`.
   */
  const findAttributionRowByReferee = async (refereeId: string): Promise<AttributionRow | null> => {
    const row = await findOne<AttributionRow>(attributionsTable, [
      { field: 'referee_id', operator: '=', value: refereeId },
    ])
    return row !== null && row !== undefined && row.referee_id === refereeId ? row : null
  }

  /**
   * Decides whether a failed insert failed because the code is taken.
   *
   * @param error - The insert error.
   * @param code - The code that was inserted.
   * @returns `true` for a code collision.
   */
  const isCodeCollision = async (error: unknown, code: string): Promise<boolean> => {
    if (isUniqueViolation(error)) return true
    try {
      // Bonds that wrap driver errors without a code: a row with this code proves the collision.
      return (await findCodeRow(code)) !== null
    } catch (_lookupError) {
      // The lookup itself failed (e.g. an aborted transaction): report the insert error.
      return false
    }
  }

  /**
   * Decides whether a failed attribution failed because the referee was already referred.
   *
   * @param error - The error from the attribution transaction.
   * @param refereeId - The referee's id.
   * @returns `true` for a duplicate referee.
   */
  const isDuplicateReferee = async (error: unknown, refereeId: string): Promise<boolean> => {
    if (isUniqueViolation(error)) return true
    try {
      return (await findAttributionRowByReferee(refereeId)) !== null
    } catch (_lookupError) {
      // The lookup itself failed: report the original error.
      return false
    }
  }

  /**
   * Finishes a conditional status move: returns the fresh row when it
   * happened, or explains why it did not.
   *
   * @param result - The `UPDATE` result.
   * @param id - The attribution id.
   * @param target - The status the move was to.
   * @returns The updated attribution.
   * @throws {ReferralError} `attribution_not_found` or `invalid_transition`.
   */
  const finishTransition = async (
    result: QueryResult,
    id: string,
    target: ReferralStatus,
  ): Promise<ReferralAttribution> => {
    const row = await findById<AttributionRow>(attributionsTable, id)
    if (row === null || row === undefined) throw attributionNotFound()
    if (!result.rowCount) {
      const { status } = rowToAttribution(row)
      throw new ReferralError(
        'invalid_transition',
        `This referral is ${status}; it cannot be marked ${target}.`,
      )
    }
    return rowToAttribution(row)
  }

  /**
   * Validates an attribution id. Ids are UUIDs; anything else cannot exist.
   *
   * @param value - The input value.
   * @returns The id.
   * @throws {ReferralError} `attribution_not_found` for a non-UUID.
   */
  const requireAttributionId = (value: unknown): string => {
    if (typeof value !== 'string' || !UUID.test(value)) throw attributionNotFound()
    return value
  }

  /**
   * Generates a random code.
   *
   * @returns The code.
   */
  const generateCode = (): string => generateReferralCode(codeLength)

  return {
    name: 'database',

    async createCode(params: CreateReferralCodeInput): Promise<ReferralCode> {
      if (!isPlainObject(params)) {
        throw new ReferralError('invalid_input', 'createCode() needs an object with a userId.')
      }
      const now = new Date()
      const userId = requireUserId(params.userId, 'userId')
      // An empty custom-code form field means "generate one", like an omitted code.
      const requestedCode: unknown = params.code
      const customCode =
        requestedCode === undefined || requestedCode === null || requestedCode === ''
          ? null
          : validateReferralCode(requestedCode)
      const maxUses = parseMaxUses(params.maxUses)
      const expiresAt = parseExpiresAt(params.expiresAt, now)
      const metadata = serializeMetadata(params.metadata)
      const attempts = customCode === null ? maxAttempts : 1

      for (let attempt = 1; attempt <= attempts; attempt++) {
        const code = customCode ?? generateCode()
        const id = randomUUID()
        try {
          await insertRow(codesTable, {
            id,
            user_id: userId,
            code,
            active: true,
            max_uses: maxUses,
            uses: 0,
            expires_at: expiresAt,
            metadata,
            created_at: now,
          })
        } catch (error) {
          if (!(await isCodeCollision(error, code))) throw error
          if (customCode !== null) {
            throw new ReferralError('code_taken', `The referral code "${code}" is already taken.`, {
              cause: error,
            })
          }
          continue
        }

        const created: ReferralCode = {
          id,
          userId,
          code,
          active: true,
          maxUses,
          uses: 0,
          expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
          createdAt: now.toISOString(),
        }
        if (metadata !== null) created.metadata = parseMetadata(metadata)
        return created
      }

      throw new Error(
        `Could not generate a free referral code in ${maxAttempts} attempts; raise codeLength.`,
      )
    },

    async getCode(code: string): Promise<ReferralCode | null> {
      const normalized = normalizeReferralCode(code)
      if (normalized === null) return null
      const row = await findCodeRow(normalized)
      return row === null ? null : rowToCode(row)
    },

    async listCodes(userId: string): Promise<ReferralCode[]> {
      const owner = requireUserId(userId, 'userId')
      const rows = await findMany<CodeRow>(codesTable, {
        where: [{ field: 'user_id', operator: '=', value: owner }],
        orderBy: [
          { field: 'created_at', direction: 'desc' },
          { field: 'id', direction: 'desc' },
        ],
        limit: MAX_LISTED_CODES,
      })
      // Exact match: ids stay case-sensitive on databases that compare text without case.
      return rows.filter((row) => row.user_id === owner).map(rowToCode)
    },

    async attributeSignup(params: AttributeSignupInput): Promise<ReferralAttribution> {
      if (!isPlainObject(params)) {
        throw new ReferralError(
          'invalid_input',
          'attributeSignup() needs an object with a code and a refereeId.',
        )
      }
      const refereeId = requireUserId(params.refereeId, 'refereeId')
      const normalized = normalizeReferralCode(params.code)
      const row = normalized === null ? null : await findCodeRow(normalized)
      if (row === null) throw codeNotFound()
      const code = rowToCode(row)

      if (code.userId === refereeId) {
        throw new ReferralError('self_referral', 'You cannot use your own referral code.')
      }
      const now = new Date()
      const reason = getReferralCodeUnavailableReason(code, now)
      if (reason !== null) throw unavailableError(reason)
      if ((await findAttributionRowByReferee(refereeId)) !== null) throw alreadyAttributed()

      const id = randomUUID()
      try {
        // One use and one attribution, all or nothing: a duplicate referee
        // (unique `referee_id`) rolls the use back.
        await withTransaction(async () => {
          const used = await query(useCodeSql, [code.id, true, now])
          if (!used.rowCount) {
            // The code changed since it was read: report its state now.
            const current = await findById<CodeRow>(codesTable, code.id)
            if (current === null || current === undefined) throw codeNotFound()
            throw unavailableError(
              getReferralCodeUnavailableReason(rowToCode(current), now) ?? 'code_exhausted',
            )
          }
          await insertRow(attributionsTable, {
            id,
            code_id: code.id,
            referrer_id: code.userId,
            referee_id: refereeId,
            status: 'pending',
            reward_amount_cents: null,
            reward_currency: null,
            created_at: now,
            updated_at: now,
          })
        })
      } catch (error) {
        if (error instanceof ReferralError) throw error
        if (await isDuplicateReferee(error, refereeId)) throw alreadyAttributed(error)
        throw error
      }

      return {
        id,
        codeId: code.id,
        referrerId: code.userId,
        refereeId,
        status: 'pending',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }
    },

    async getAttributionForReferee(refereeId: string): Promise<ReferralAttribution | null> {
      const row = await findAttributionRowByReferee(requireUserId(refereeId, 'refereeId'))
      return row === null ? null : rowToAttribution(row)
    },

    async markQualified(
      attributionId: string,
      reward?: ReferralReward,
    ): Promise<ReferralAttribution> {
      const { amountCents, currency } = parseReward(reward, defaultCurrency)
      const id = requireAttributionId(attributionId)
      const result = await query(qualifySql, [
        id,
        'qualified',
        amountCents,
        currency,
        new Date(),
        'pending',
      ])
      return finishTransition(result, id, 'qualified')
    },

    async markRewarded(attributionId: string): Promise<ReferralAttribution> {
      const id = requireAttributionId(attributionId)
      const result = await query(rewardSql, [id, 'rewarded', new Date(), 'qualified'])
      return finishTransition(result, id, 'rewarded')
    },

    async markRejected(attributionId: string): Promise<ReferralAttribution> {
      const id = requireAttributionId(attributionId)
      const result = await query(rejectSql, [id, 'rejected', new Date(), 'pending', 'qualified'])
      return finishTransition(result, id, 'rejected')
    },

    async getStats(userId: string): Promise<ReferralStats> {
      const referrerId = requireUserId(userId, 'userId')
      const result = await query<StatsRow>(statsSql, [
        referrerId,
        'qualified',
        'rewarded',
        'rejected',
      ])
      const row = result.rows[0]
      return {
        totalReferrals: toCount(row?.total),
        qualifiedReferrals: toCount(row?.qualified),
        rewardedReferrals: toCount(row?.rewarded),
        totalRewardCents: toCount(row?.reward_cents),
      }
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: ReferralProvider | null = null

/**
 * Default database referral provider (default tables, 8-character codes,
 * USD rewards). Lazily created on first property access.
 */
export const provider: ReferralProvider = new Proxy({} as ReferralProvider, {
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
