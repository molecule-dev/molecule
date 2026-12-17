/**
 * Database-backed implementation of `ShortLinksProvider`.
 *
 * CRUD goes through the bonded `@molecule/api-database` DataStore; the click
 * counter is one parameterized `UPDATE … SET clicks = clicks + 1` through
 * `query()`, so concurrent redirects never lose a count. Every identifier in
 * raw SQL is a validated table name or a fixed snake_case column, and every
 * value is a `$N` parameter.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  create as insertRow,
  deleteById,
  deleteMany,
  findById,
  findMany,
  findOne,
  query,
  updateById,
  type WhereCondition,
} from '@molecule/api-database'
import {
  type CreateShortLinkInput,
  isReservedShortLinkCode,
  isShortLinkCodeFormat,
  type ListShortLinksOptions,
  type ShortLink,
  type ShortLinkClickInput,
  ShortLinkError,
  type ShortLinksProvider,
  validateShortLinkCode,
  validateTargetUrl,
} from '@molecule/api-short-links'

import { generateBase62Code } from './codes.js'
import type { DatabaseShortLinksConfig } from './types.js'

/** Default links table. */
const DEFAULT_TABLE = 'short_links'

/** Default clicks table. */
const DEFAULT_CLICKS_TABLE = 'short_link_clicks'

/** Default generated-code length. */
const DEFAULT_CODE_LENGTH = 7

/** Default number of generated codes tried before giving up. */
const DEFAULT_MAX_ATTEMPTS = 5

/** Page size when `list()` gets no usable `limit`. */
export const DEFAULT_LIST_LIMIT = 50

/** Largest page `list()` returns; a bigger `limit` is clamped to it. */
export const MAX_LIST_LIMIT = 100

/** Longest accepted title. */
const MAX_TITLE_LENGTH = 500

/** Longest accepted `createdBy`. */
const MAX_CREATED_BY_LENGTH = 255

/** Longest accepted metadata, as JSON text. */
const MAX_METADATA_JSON_LENGTH = 16_384

/** Longest stored referrer. */
const MAX_REFERRER_LENGTH = 2048

/** Longest stored user agent. */
const MAX_USER_AGENT_LENGTH = 512

/** A table name that is safe to write into SQL text. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Control, format and line/paragraph-separator characters, stripped from click headers. */
const UNSAFE_HEADER_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** An ISO 3166-1 alpha-2 country code, any case. */
const COUNTRY_CODE = /^[A-Za-z]{2}$/

/** Driver error codes that mean "unique constraint violated" (Postgres, MySQL, SQLite). */
const UNIQUE_VIOLATION_CODES = new Set([
  '23505',
  'ER_DUP_ENTRY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
])

/** Driver messages that mean "unique constraint violated", for bonds that drop the code. */
const UNIQUE_VIOLATION_MESSAGE = /unique constraint|duplicate key|duplicate entry/i

/** A links-table row as the database bonds return it. */
interface ShortLinkRow {
  id: string
  code: string
  target_url: string
  title: string | null
  created_by: string | null
  clicks: number | string | bigint
  expires_at: string | Date | null
  active: boolean | number | string
  metadata: string | Record<string, unknown> | null
  created_at: string | Date
  updated_at: string | Date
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
 * Converts a database counter (a number, or a string/BigInt for `BIGINT`) to a number.
 *
 * @param value - The stored value.
 * @returns The count (0 when unreadable).
 */
const toCount = (value: number | string | bigint): number => {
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
const parseMetadata = (value: ShortLinkRow['metadata']): Record<string, unknown> | undefined => {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') return isPlainObject(value) ? value : undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : undefined
  } catch (_error) {
    // Unparseable metadata is dropped from the read; the link itself still resolves.
    return undefined
  }
}

/**
 * Converts a links-table row to a `ShortLink`.
 *
 * @param row - The row.
 * @returns The link.
 */
const rowToLink = (row: ShortLinkRow): ShortLink => {
  const link: ShortLink = {
    id: String(row.id),
    code: row.code,
    targetUrl: row.target_url,
    clicks: toCount(row.clicks),
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : toIso(row.expires_at),
    active: toBoolean(row.active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
  if (row.title !== null && row.title !== undefined) link.title = row.title
  if (row.created_by !== null && row.created_by !== undefined) link.createdBy = row.created_by
  const metadata = parseMetadata(row.metadata)
  if (metadata !== undefined) link.metadata = metadata
  return link
}

/**
 * Checks whether a link has expired.
 *
 * @param link - The link.
 * @param now - The current time.
 * @returns `true` once `expiresAt` is at or before `now`.
 */
const isExpired = (link: ShortLink, now: Date): boolean => {
  return (
    link.expiresAt !== null &&
    link.expiresAt !== undefined &&
    Date.parse(link.expiresAt) <= now.getTime()
  )
}

/**
 * Checks whether a stored target is still one `validateTargetUrl` accepts
 * (a row written outside this bond could hold anything).
 *
 * @param targetUrl - The stored target.
 * @returns `true` when it is safe to redirect to.
 */
const isSafeTarget = (targetUrl: string): boolean => {
  try {
    validateTargetUrl(targetUrl)
    return true
  } catch (_error) {
    return false
  }
}

/**
 * Truncates to at most `max` UTF-16 units without splitting a surrogate pair.
 *
 * @param value - The text.
 * @param max - The maximum length.
 * @returns The truncated text.
 */
const truncate = (value: string, max: number): string => {
  if (value.length <= max) return value
  const code = value.charCodeAt(max - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max
  return value.slice(0, end)
}

/**
 * Cleans an untrusted header value for storage.
 *
 * @param value - The raw value.
 * @param max - The maximum stored length.
 * @returns The cleaned text, or `null` when nothing usable is left.
 */
const cleanHeader = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null
  const cleaned = truncate(value.replace(UNSAFE_HEADER_CHARACTERS, '').trim(), max)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Builds the stored click row from untrusted request details.
 *
 * @param click - The request details.
 * @returns The sanitized `referrer`, `user_agent` and `country` columns.
 */
const sanitizeClick = (
  click: ShortLinkClickInput | undefined,
): { referrer: string | null; user_agent: string | null; country: string | null } => {
  const country = click?.country
  return {
    referrer: cleanHeader(click?.referrer, MAX_REFERRER_LENGTH),
    user_agent: cleanHeader(click?.userAgent, MAX_USER_AGENT_LENGTH),
    country:
      typeof country === 'string' && COUNTRY_CODE.test(country) ? country.toUpperCase() : null,
  }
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
 * Normalizes `expiresAt` input.
 *
 * @param value - A `Date`, a date string, `null` or `undefined`.
 * @param now - The current time.
 * @returns The expiry as a `Date`, or `null` for "never".
 * @throws {ShortLinkError} `invalid_input` for an unparseable or past date.
 */
const parseExpiresAt = (value: unknown, now: Date): Date | null => {
  if (value === undefined || value === null) return null
  const date =
    value instanceof Date ? value : typeof value === 'string' ? new Date(value) : new Date(NaN)
  if (Number.isNaN(date.getTime())) {
    throw new ShortLinkError('invalid_input', 'expiresAt must be a valid date.')
  }
  if (date.getTime() <= now.getTime()) {
    throw new ShortLinkError('invalid_input', 'expiresAt must be in the future.')
  }
  return new Date(date.getTime())
}

/**
 * Normalizes an optional string field.
 *
 * @param value - The input value.
 * @param field - Field name for the error message.
 * @param max - Maximum length.
 * @returns The string, or `null` when omitted or empty.
 * @throws {ShortLinkError} `invalid_input` for a non-string or over-long value.
 */
const optionalString = (value: unknown, field: string, max: number): string | null => {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new ShortLinkError('invalid_input', `${field} must be a string.`)
  }
  if (value.length > max) {
    throw new ShortLinkError('invalid_input', `${field} must be at most ${max} characters.`)
  }
  return value
}

/**
 * Normalizes metadata input to JSON text.
 *
 * @param value - The input value.
 * @returns The JSON text, or `null` when omitted.
 * @throws {ShortLinkError} `invalid_input` when not a JSON-serializable plain object or too large.
 */
const serializeMetadata = (value: unknown): string | null => {
  if (value === undefined || value === null) return null
  if (!isPlainObject(value)) {
    throw new ShortLinkError('invalid_input', 'metadata must be a plain object.')
  }
  let json: string
  try {
    json = JSON.stringify(value)
  } catch (error) {
    throw new ShortLinkError('invalid_input', 'metadata must be JSON-serializable.', {
      cause: error,
    })
  }
  if (json.length > MAX_METADATA_JSON_LENGTH) {
    throw new ShortLinkError(
      'invalid_input',
      `metadata must be at most ${MAX_METADATA_JSON_LENGTH} characters as JSON.`,
    )
  }
  return json
}

/**
 * Normalizes a pagination number from possibly-garbage input (e.g. `Number(req.query.limit)`).
 *
 * @param value - The input value.
 * @param fallback - Value for a missing or non-finite input.
 * @param min - Lower bound.
 * @param max - Upper bound.
 * @returns The integer, clamped to `[min, max]`.
 */
const clampInteger = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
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
 * Creates a database-backed short-links provider.
 *
 * @param config - Optional table names, click logging, code length, retries and reserved words.
 * @returns A `ShortLinksProvider` backed by the bonded `@molecule/api-database`.
 * @throws {RangeError} For an out-of-range `codeLength` or `maxAttempts`.
 * @throws {TypeError} For a table name that is not a plain SQL identifier.
 */
export const createProvider = (config: DatabaseShortLinksConfig = {}): ShortLinksProvider => {
  const tableName = configTable(config.tableName, 'tableName', DEFAULT_TABLE)
  const clicksTableName = configTable(
    config.clicksTableName,
    'clicksTableName',
    DEFAULT_CLICKS_TABLE,
  )
  const recordClicks = config.recordClicks ?? true
  const codeLength = configInteger(config.codeLength, 'codeLength', DEFAULT_CODE_LENGTH, 6, 64)
  const maxAttempts = configInteger(config.maxAttempts, 'maxAttempts', DEFAULT_MAX_ATTEMPTS, 1, 20)
  const reservedCodes = [...(config.reservedCodes ?? [])]

  // Increments only a link that is still active and unexpired at this instant,
  // so a concurrent deactivate/expiry can never be counted past.
  const incrementSql =
    `UPDATE ${tableName} SET clicks = clicks + 1, updated_at = $2 ` +
    `WHERE id = $1 AND active = $3 AND (expires_at IS NULL OR expires_at > $2)`

  /**
   * Reads the row with exactly this code. Some databases (MySQL's default
   * collation) compare text case-insensitively; the exact check keeps codes
   * case-sensitive everywhere.
   *
   * @param code - A code with the valid format.
   * @returns The row, or `null`.
   */
  const findRowByCode = async (code: string): Promise<ShortLinkRow | null> => {
    const row = await findOne<ShortLinkRow>(tableName, [
      { field: 'code', operator: '=', value: code },
    ])
    return row !== null && row !== undefined && row.code === code ? row : null
  }

  /**
   * Reads the row with this code, or throws `not_found`.
   *
   * @param code - The code.
   * @returns The row.
   * @throws {ShortLinkError} `not_found` when no link has this code.
   */
  const requireRowByCode = async (code: string): Promise<ShortLinkRow> => {
    const row = isShortLinkCodeFormat(code) ? await findRowByCode(code) : null
    if (row === null) {
      throw new ShortLinkError('not_found', 'Short link not found.')
    }
    return row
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
      return (
        (await findOne<ShortLinkRow>(tableName, [
          { field: 'code', operator: '=', value: code },
        ])) !== null
      )
    } catch (_lookupError) {
      // The lookup itself failed (e.g. an aborted transaction): report the insert error.
      return false
    }
  }

  /**
   * Generates a random code that is not a reserved word.
   *
   * @returns The code.
   */
  const generateCode = (): string => {
    let code = generateBase62Code(codeLength)
    while (isReservedShortLinkCode(code, reservedCodes)) code = generateBase62Code(codeLength)
    return code
  }

  return {
    name: 'database',

    async create(input: CreateShortLinkInput): Promise<ShortLink> {
      if (!isPlainObject(input)) {
        throw new ShortLinkError('invalid_input', 'create() needs an object with a targetUrl.')
      }
      const now = new Date()
      const targetUrl = validateTargetUrl(input.targetUrl)
      // An empty custom-code form field means "generate one", like an omitted code.
      const requestedCode: unknown = input.code
      const customCode =
        requestedCode === undefined || requestedCode === null || requestedCode === ''
          ? null
          : validateShortLinkCode(requestedCode, reservedCodes)
      const title = optionalString(input.title, 'title', MAX_TITLE_LENGTH)
      const createdBy = optionalString(input.createdBy, 'createdBy', MAX_CREATED_BY_LENGTH)
      const expiresAt = parseExpiresAt(input.expiresAt, now)
      const metadata = serializeMetadata(input.metadata)
      const attempts = customCode === null ? maxAttempts : 1

      for (let attempt = 1; attempt <= attempts; attempt++) {
        const code = customCode ?? generateCode()
        const id = randomUUID()
        try {
          await insertRow(tableName, {
            id,
            code,
            target_url: targetUrl,
            title,
            created_by: createdBy,
            clicks: 0,
            expires_at: expiresAt,
            active: true,
            metadata,
            created_at: now,
            updated_at: now,
          })
        } catch (error) {
          if (!(await isCodeCollision(error, code))) throw error
          if (customCode !== null) {
            throw new ShortLinkError('code_taken', `The short code "${code}" is already taken.`, {
              cause: error,
            })
          }
          continue
        }

        const link: ShortLink = {
          id,
          code,
          targetUrl,
          clicks: 0,
          expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
          active: true,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        }
        if (title !== null) link.title = title
        if (createdBy !== null) link.createdBy = createdBy
        if (metadata !== null) link.metadata = parseMetadata(metadata)
        return link
      }

      throw new Error(
        `Could not generate a free short code in ${maxAttempts} attempts; raise codeLength.`,
      )
    },

    async resolve(code: string, click?: ShortLinkClickInput): Promise<ShortLink | null> {
      if (!isShortLinkCodeFormat(code)) return null
      const row = await findRowByCode(code)
      if (row === null) return null
      const link = rowToLink(row)
      const now = new Date()
      if (!link.active || isExpired(link, now) || !isSafeTarget(link.targetUrl)) return null

      const updated = await query(incrementSql, [link.id, now, true])
      if (!updated.rowCount) return null

      if (recordClicks) {
        await insertRow(clicksTableName, {
          id: randomUUID(),
          link_id: link.id,
          ...sanitizeClick(click),
          created_at: now,
        })
      }

      const fresh = await findById<ShortLinkRow>(tableName, link.id)
      return fresh !== null && fresh !== undefined
        ? rowToLink(fresh)
        : { ...link, clicks: link.clicks + 1, updatedAt: now.toISOString() }
    },

    async getByCode(code: string): Promise<ShortLink | null> {
      if (!isShortLinkCodeFormat(code)) return null
      const row = await findRowByCode(code)
      return row === null ? null : rowToLink(row)
    },

    async list(options: ListShortLinksOptions = {}): Promise<ShortLink[]> {
      if (!isPlainObject(options)) {
        throw new ShortLinkError('invalid_input', 'list() options must be an object.')
      }
      const hasOwner = Object.prototype.hasOwnProperty.call(options, 'createdBy')
      const createdBy: unknown = options.createdBy
      if (hasOwner && (typeof createdBy !== 'string' || createdBy.length === 0)) {
        throw new ShortLinkError(
          'invalid_input',
          'createdBy must be a non-empty user id. Omit it to list every link.',
        )
      }
      const where: WhereCondition[] = hasOwner
        ? [{ field: 'created_by', operator: '=', value: createdBy }]
        : []
      const rows = await findMany<ShortLinkRow>(tableName, {
        ...(where.length > 0 ? { where } : {}),
        orderBy: [
          { field: 'created_at', direction: 'desc' },
          { field: 'id', direction: 'desc' },
        ],
        limit: clampInteger(options.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT),
        offset: clampInteger(options.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      })
      return rows.map(rowToLink)
    },

    async deactivate(code: string): Promise<void> {
      const row = await requireRowByCode(code)
      await updateById(tableName, row.id, { active: false, updated_at: new Date() })
    },

    async delete(code: string): Promise<void> {
      const row = await requireRowByCode(code)
      if (recordClicks) {
        await deleteMany(clicksTableName, [{ field: 'link_id', operator: '=', value: row.id }])
      }
      await deleteById(tableName, row.id)
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: ShortLinksProvider | null = null

/**
 * Default database short-links provider (default tables, 7-character codes,
 * click logging on). Lazily created on first property access.
 */
export const provider: ShortLinksProvider = new Proxy({} as ShortLinksProvider, {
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
