/**
 * Unit tests for the database short-links provider, with `@molecule/api-database` mocked:
 * validation before any write, the exact parameterized SQL, collision retry, and row mapping.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: vi.fn(),
  deleteById: vi.fn(),
  deleteMany: vi.fn(),
  findById: vi.fn(),
  findMany: vi.fn(),
  findOne: vi.fn(),
  query: vi.fn(),
  updateById: vi.fn(),
}))

import * as db from '@molecule/api-database'
import { isShortLinkError, ShortLinkError } from '@molecule/api-short-links'

import { createProvider, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, provider } from '../provider.js'

const mockCreate = vi.mocked(db.create)
const mockDeleteById = vi.mocked(db.deleteById)
const mockDeleteMany = vi.mocked(db.deleteMany)
const mockFindById = vi.mocked(db.findById)
const mockFindMany = vi.mocked(db.findMany)
const mockFindOne = vi.mocked(db.findOne)
const mockQuery = vi.mocked(db.query)
const mockUpdateById = vi.mocked(db.updateById)

const LINK_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

/**
 * Builds a stored links-table row.
 *
 * @param overrides - Columns to replace.
 * @returns The row.
 */
const makeRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: LINK_ID,
  code: 'spring-sale',
  target_url: 'https://example.com/sale',
  title: null,
  created_by: null,
  clicks: 0,
  expires_at: null,
  active: true,
  metadata: null,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

/**
 * Awaits a promise expected to reject with a `ShortLinkError`.
 *
 * @param promise - The call.
 * @returns The error.
 */
const rejection = async (promise: Promise<unknown>): Promise<ShortLinkError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof ShortLinkError) return error
    throw error
  }
  throw new Error('expected a ShortLinkError rejection')
}

/**
 * The data object passed to the Nth `create()` call.
 *
 * @param call - Zero-based call index.
 * @returns The inserted row.
 */
const insertedRow = (call = 0): Record<string, unknown> =>
  mockCreate.mock.calls[call][1] as Record<string, unknown>

describe('database short-links provider (unit)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockCreate.mockResolvedValue({ data: null, affected: 1 })
    mockDeleteById.mockResolvedValue({ data: null, affected: 1 })
    mockDeleteMany.mockResolvedValue({ data: null, affected: 0 })
    mockFindById.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([])
    mockFindOne.mockResolvedValue(null)
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 })
    mockUpdateById.mockResolvedValue({ data: null, affected: 1 })
  })

  describe('create', () => {
    it('inserts a validated row with a random 7-character base62 code', async () => {
      const link = await createProvider().create({ targetUrl: 'HTTPS://Example.com/a?b=1' })

      expect(mockCreate).toHaveBeenCalledTimes(1)
      expect(mockCreate.mock.calls[0][0]).toBe('short_links')
      const row = insertedRow()
      expect(row.code).toMatch(/^[0-9A-Za-z]{7}$/)
      expect(row).toMatchObject({
        target_url: 'https://example.com/a?b=1',
        title: null,
        created_by: null,
        clicks: 0,
        expires_at: null,
        active: true,
        metadata: null,
      })
      expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(row.created_at).toBeInstanceOf(Date)
      expect(row.updated_at).toEqual(row.created_at)

      expect(link).toEqual({
        id: row.id,
        code: row.code,
        targetUrl: 'https://example.com/a?b=1',
        clicks: 0,
        expiresAt: null,
        active: true,
        createdAt: (row.created_at as Date).toISOString(),
        updatedAt: (row.created_at as Date).toISOString(),
      })
    })

    it('stores a custom code, title, owner, future expiry and metadata', async () => {
      const expiresAt = new Date(Date.now() + 86_400_000)
      const link = await createProvider().create({
        targetUrl: 'https://example.com/',
        code: 'Spring_Sale-2026',
        title: 'Spring sale',
        createdBy: 'user-1',
        expiresAt: expiresAt.toISOString(),
        metadata: { campaign: 'spring', tags: ['a', 'b'] },
      })

      const row = insertedRow()
      expect(row.code).toBe('Spring_Sale-2026')
      expect(row.title).toBe('Spring sale')
      expect(row.created_by).toBe('user-1')
      expect(row.expires_at).toEqual(expiresAt)
      expect(row.metadata).toBe('{"campaign":"spring","tags":["a","b"]}')
      expect(link).toMatchObject({
        code: 'Spring_Sale-2026',
        title: 'Spring sale',
        createdBy: 'user-1',
        expiresAt: expiresAt.toISOString(),
        metadata: { campaign: 'spring', tags: ['a', 'b'] },
      })
    })

    it.each([undefined, null, ''])('generates a code when code is %j', async (code) => {
      await createProvider().create({
        targetUrl: 'https://example.com/',
        code: code as string | undefined,
      })
      expect(insertedRow().code).toMatch(/^[0-9A-Za-z]{7}$/)
    })

    it('honors codeLength', async () => {
      await createProvider({ codeLength: 12 }).create({ targetUrl: 'https://example.com/' })
      expect(insertedRow().code).toMatch(/^[0-9A-Za-z]{12}$/)
    })

    it.each([
      'javascript:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'https://example.com/\r\nSet-Cookie: a=b',
      'https://' + 'user:pass' + '@example.com/',
      '/relative',
    ])('rejects the target %j before touching the database', async (targetUrl) => {
      const error = await rejection(createProvider().create({ targetUrl }))
      expect(error.code).toBe('invalid_target_url')
      expect(error.statusCode).toBe(400)
      expect(mockCreate).not.toHaveBeenCalled()
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it.each([
      ['ab', 'invalid_code'],
      ['has space', 'invalid_code'],
      ["x' OR '1'='1", 'invalid_code'],
      ['a'.repeat(65), 'invalid_code'],
      ['admin', 'reserved_code'],
      ['API', 'reserved_code'],
      ['Health', 'reserved_code'],
    ])('rejects the custom code %j as %s before touching the database', async (code, expected) => {
      const error = await rejection(
        createProvider().create({ targetUrl: 'https://example.com/', code }),
      )
      expect(error.code).toBe(expected)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('refuses configured reserved words in any case', async () => {
      const error = await rejection(
        createProvider({ reservedCodes: ['pricing'] }).create({
          targetUrl: 'https://example.com/',
          code: 'PRICING',
        }),
      )
      expect(error.code).toBe('reserved_code')
    })

    it.each([
      ['a non-object input', null],
      ['a non-string title', { targetUrl: 'https://example.com/', title: 42 }],
      ['an over-long title', { targetUrl: 'https://example.com/', title: 'x'.repeat(501) }],
      ['a non-string createdBy', { targetUrl: 'https://example.com/', createdBy: 7 }],
      ['an over-long createdBy', { targetUrl: 'https://example.com/', createdBy: 'u'.repeat(256) }],
      ['an unparseable expiresAt', { targetUrl: 'https://example.com/', expiresAt: 'soon' }],
      ['a numeric expiresAt', { targetUrl: 'https://example.com/', expiresAt: 1 }],
      [
        'a past expiresAt',
        { targetUrl: 'https://example.com/', expiresAt: new Date(Date.now() - 1000) },
      ],
      ['array metadata', { targetUrl: 'https://example.com/', metadata: ['a'] }],
      ['Date metadata', { targetUrl: 'https://example.com/', metadata: new Date() }],
      ['BigInt metadata', { targetUrl: 'https://example.com/', metadata: { n: 1n } }],
      ['huge metadata', { targetUrl: 'https://example.com/', metadata: { s: 'x'.repeat(16_400) } }],
    ])('rejects %s as invalid_input', async (_label, input) => {
      const error = await rejection(createProvider().create(input as never))
      expect(error.code).toBe('invalid_input')
      expect(error.statusCode).toBe(400)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('keeps the JSON.stringify failure as the cause for unserializable metadata', async () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular
      const error = await rejection(
        createProvider().create({ targetUrl: 'https://example.com/', metadata: circular }),
      )
      expect(error.code).toBe('invalid_input')
      expect(error.cause).toBeInstanceOf(TypeError)
    })

    it.each([
      ['Postgres 23505', Object.assign(new Error('duplicate key value'), { code: '23505' })],
      ['MySQL ER_DUP_ENTRY', Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' })],
      ['MySQL errno 1062', Object.assign(new Error('dup'), { errno: 1062 })],
      [
        'SQLite SQLITE_CONSTRAINT_UNIQUE',
        Object.assign(new Error('constraint'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      ],
      ['a bond message', new Error('UNIQUE constraint failed: short_links.code')],
      [
        'a wrapped cause',
        new Error('insert failed', { cause: Object.assign(new Error('x'), { code: '23505' }) }),
      ],
    ])('retries a generated code after a %s collision', async (_label, collision) => {
      mockCreate.mockRejectedValueOnce(collision)
      const link = await createProvider().create({ targetUrl: 'https://example.com/' })

      expect(mockCreate).toHaveBeenCalledTimes(2)
      expect(insertedRow(1).code).toBe(link.code)
      expect(insertedRow(1).code).not.toBe(insertedRow(0).code)
      expect(insertedRow(1).id).not.toBe(insertedRow(0).id)
    })

    it('treats an uncoded insert error as a collision when the code now exists', async () => {
      mockCreate.mockRejectedValueOnce(new Error('insert failed'))
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider().create({ targetUrl: 'https://example.com/' })
      expect(mockCreate).toHaveBeenCalledTimes(2)
    })

    it('rethrows an insert error that is not a collision, without retrying', async () => {
      const failure = new Error('relation "short_links" does not exist')
      mockCreate.mockRejectedValueOnce(failure)
      await expect(createProvider().create({ targetUrl: 'https://example.com/' })).rejects.toBe(
        failure,
      )
      expect(mockCreate).toHaveBeenCalledTimes(1)
    })

    it('rethrows the insert error when the collision lookup itself fails', async () => {
      const failure = new Error('insert failed')
      mockCreate.mockRejectedValueOnce(failure)
      mockFindOne.mockRejectedValueOnce(new Error('current transaction is aborted'))
      await expect(createProvider().create({ targetUrl: 'https://example.com/' })).rejects.toBe(
        failure,
      )
    })

    it('gives up after maxAttempts generated codes collide', async () => {
      mockCreate.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }))
      await expect(
        createProvider({ maxAttempts: 3 }).create({ targetUrl: 'https://example.com/' }),
      ).rejects.toThrow(/Could not generate a free short code in 3 attempts/)
      expect(mockCreate).toHaveBeenCalledTimes(3)
    })

    it('answers a taken custom code with code_taken (409) and does not retry', async () => {
      const collision = Object.assign(new Error('dup'), { code: '23505' })
      mockCreate.mockRejectedValueOnce(collision)
      const error = await rejection(
        createProvider().create({ targetUrl: 'https://example.com/', code: 'taken-code' }),
      )
      expect(error.code).toBe('code_taken')
      expect(error.statusCode).toBe(409)
      expect(error.cause).toBe(collision)
      expect(isShortLinkError(error, 'code_taken')).toBe(true)
      expect(mockCreate).toHaveBeenCalledTimes(1)
    })
  })

  describe('resolve', () => {
    const INCREMENT_SQL =
      'UPDATE short_links SET clicks = clicks + 1, updated_at = $2 ' +
      'WHERE id = $1 AND active = $3 AND (expires_at IS NULL OR expires_at > $2)'

    it('increments with one parameterized conditional UPDATE and records the click', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow({ clicks: 4 }))
      mockFindById.mockResolvedValueOnce(makeRow({ clicks: 5 }))

      const link = await createProvider().resolve('spring-sale', {
        referrer: 'https://news.example/',
        userAgent: 'Mozilla/5.0',
        country: 'de',
      })

      expect(mockFindOne).toHaveBeenCalledWith('short_links', [
        { field: 'code', operator: '=', value: 'spring-sale' },
      ])
      expect(mockQuery).toHaveBeenCalledTimes(1)
      const [sql, values] = mockQuery.mock.calls[0]
      expect(sql).toBe(INCREMENT_SQL)
      expect(values).toEqual([LINK_ID, expect.any(Date), true])
      expect(mockCreate).toHaveBeenCalledWith('short_link_clicks', {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        link_id: LINK_ID,
        referrer: 'https://news.example/',
        user_agent: 'Mozilla/5.0',
        country: 'DE',
        created_at: (values as unknown[])[1],
      })
      expect(mockFindById).toHaveBeenCalledWith('short_links', LINK_ID)
      expect(link?.clicks).toBe(5)
    })

    it('never puts the code or request data into SQL text', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow({ code: 'abc-123' }))
      await createProvider().resolve('abc-123', { referrer: "'; DROP TABLE x;--" })
      const [sql] = mockQuery.mock.calls[0]
      expect(sql).not.toContain('abc-123')
      expect(sql).not.toContain('DROP')
    })

    it('uses configured table names in the SQL and the click insert', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider({ tableName: 'links', clicksTableName: 'link_hits' }).resolve(
        'spring-sale',
      )
      expect(mockFindOne.mock.calls[0][0]).toBe('links')
      expect(mockQuery.mock.calls[0][0]).toMatch(/^UPDATE links SET clicks = clicks \+ 1/)
      expect(mockCreate.mock.calls[0][0]).toBe('link_hits')
    })

    it.each(['ab', '', 'bad/code', "x' OR '1'='1", 'a'.repeat(65)])(
      'returns null for the malformed code %j without querying',
      async (code) => {
        await expect(createProvider().resolve(code)).resolves.toBeNull()
        expect(mockFindOne).not.toHaveBeenCalled()
        expect(mockQuery).not.toHaveBeenCalled()
      },
    )

    it('returns null for an unknown code without counting', async () => {
      await expect(createProvider().resolve('unknown')).resolves.toBeNull()
      expect(mockQuery).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it.each([
      ['an inactive link (boolean)', { active: false }],
      ['an inactive link (sqlite 0)', { active: 0 }],
      ['an expired link', { expires_at: new Date(Date.now() - 1000) }],
      ['an expired link (ISO text)', { expires_at: '2020-01-01T00:00:00.000Z' }],
      ['a stored javascript: target', { target_url: 'javascript:alert(1)' }],
      ['a stored data: target', { target_url: 'data:text/html,x' }],
    ])('returns null for %s without counting', async (_label, overrides) => {
      mockFindOne.mockResolvedValueOnce(makeRow(overrides))
      await expect(createProvider().resolve('spring-sale')).resolves.toBeNull()
      expect(mockQuery).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('returns null for a row whose code differs only in case (case-insensitive collation)', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow({ code: 'Spring-Sale' }))
      await expect(createProvider().resolve('spring-sale')).resolves.toBeNull()
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('returns null and records nothing when the conditional UPDATE matched no row', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
      await expect(createProvider().resolve('spring-sale')).resolves.toBeNull()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('resolves a link whose expiry is still in the future', async () => {
      const expiresAt = new Date(Date.now() + 60_000)
      mockFindOne.mockResolvedValueOnce(makeRow({ expires_at: expiresAt }))
      mockFindById.mockResolvedValueOnce(makeRow({ expires_at: expiresAt, clicks: 1 }))
      const link = await createProvider().resolve('spring-sale')
      expect(link?.expiresAt).toBe(expiresAt.toISOString())
      expect(link?.clicks).toBe(1)
    })

    it('skips the click row with recordClicks: false', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider({ recordClicks: false }).resolve('spring-sale', { referrer: 'r' })
      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('sanitizes untrusted click headers before storing them', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider().resolve('spring-sale', {
        referrer: ' https://a.example/\r\nX-Injected: 1\u0000 ',
        userAgent: `UA ${'x'.repeat(600)}`,
        country: 'USA',
      })
      const click = mockCreate.mock.calls[0][1] as Record<string, unknown>
      expect(click.referrer).toBe('https://a.example/X-Injected: 1')
      expect(click.user_agent).toHaveLength(512)
      expect(click.country).toBeNull()
    })

    it('stores null for missing, empty or non-string click fields', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider().resolve('spring-sale', {
        referrer: '\r\n',
        userAgent: 42 as unknown as string,
      })
      expect(mockCreate.mock.calls[0][1]).toMatchObject({
        referrer: null,
        user_agent: null,
        country: null,
      })
    })

    it('does not split a surrogate pair when truncating', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      const emoji = String.fromCodePoint(0x1f600)
      await createProvider().resolve('spring-sale', { userAgent: 'x'.repeat(511) + emoji })
      const click = mockCreate.mock.calls[0][1] as Record<string, unknown>
      expect(click.user_agent).toBe('x'.repeat(511))
    })

    it('falls back to the read row plus one when the re-read finds nothing', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow({ clicks: 9 }))
      const link = await createProvider().resolve('spring-sale')
      expect(link?.clicks).toBe(10)
    })
  })

  describe('getByCode and row mapping', () => {
    it('maps Postgres-typed rows (Date, BIGINT text, boolean, parsed JSONB)', async () => {
      mockFindOne.mockResolvedValueOnce(
        makeRow({
          clicks: '9007199254740991',
          active: true,
          expires_at: new Date('2030-01-01T00:00:00Z'),
          created_at: new Date('2026-12-01T00:00:00Z'),
          updated_at: new Date('2026-12-02T00:00:00Z'),
          metadata: { campaign: 'x' },
          title: 'T',
          created_by: 'user-1',
        }),
      )
      await expect(createProvider().getByCode('spring-sale')).resolves.toEqual({
        id: LINK_ID,
        code: 'spring-sale',
        targetUrl: 'https://example.com/sale',
        title: 'T',
        createdBy: 'user-1',
        clicks: 9007199254740991,
        expiresAt: '2030-01-01T00:00:00.000Z',
        active: true,
        metadata: { campaign: 'x' },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      })
    })

    it('maps SQLite/MySQL-typed rows (ISO text, 0/1, JSON text, bigint)', async () => {
      mockFindOne.mockResolvedValueOnce(
        makeRow({ clicks: 3n, active: 0, metadata: '{"a":1}', expires_at: null }),
      )
      const link = await createProvider().getByCode('spring-sale')
      expect(link).toMatchObject({ clicks: 3, active: false, metadata: { a: 1 }, expiresAt: null })
      expect(link).not.toHaveProperty('title')
      expect(link).not.toHaveProperty('createdBy')
    })

    it.each([
      ['unparseable JSON text', 'not json'],
      ['a JSON array', '[1,2]'],
      ['an array value', [1, 2]],
    ])('omits metadata stored as %s', async (_label, metadata) => {
      mockFindOne.mockResolvedValueOnce(makeRow({ metadata }))
      const link = await createProvider().getByCode('spring-sale')
      expect(link).not.toHaveProperty('metadata')
    })

    it.each([
      ['t', true],
      ['1', true],
      ['true', true],
      ['f', false],
      ['0', false],
    ])('reads the active value %j as %s', async (active, expected) => {
      mockFindOne.mockResolvedValueOnce(makeRow({ active }))
      expect((await createProvider().getByCode('spring-sale'))?.active).toBe(expected)
    })

    it('returns inactive and expired links without counting', async () => {
      mockFindOne.mockResolvedValueOnce(
        makeRow({ active: false, expires_at: '2020-01-01T00:00:00.000Z' }),
      )
      const link = await createProvider().getByCode('spring-sale')
      expect(link).toMatchObject({ active: false, expiresAt: '2020-01-01T00:00:00.000Z' })
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('returns null for unknown, malformed or case-mismatched codes', async () => {
      await expect(createProvider().getByCode('unknown')).resolves.toBeNull()
      await expect(createProvider().getByCode('no')).resolves.toBeNull()
      mockFindOne.mockResolvedValueOnce(makeRow({ code: 'SPRING-SALE' }))
      await expect(createProvider().getByCode('spring-sale')).resolves.toBeNull()
      expect(mockFindOne).toHaveBeenCalledTimes(2)
    })
  })

  describe('list', () => {
    const ORDER = [
      { field: 'created_at', direction: 'desc' },
      { field: 'id', direction: 'desc' },
    ]

    it('lists every link newest first with the default page', async () => {
      mockFindMany.mockResolvedValueOnce([makeRow(), makeRow({ id: 'b', code: 'other-code' })])
      const links = await createProvider().list()
      expect(mockFindMany).toHaveBeenCalledWith('short_links', {
        orderBy: ORDER,
        limit: DEFAULT_LIST_LIMIT,
        offset: 0,
      })
      expect(links.map((link) => link.code)).toEqual(['spring-sale', 'other-code'])
    })

    it('scopes by owner when createdBy is given', async () => {
      await createProvider().list({ createdBy: 'user-1', limit: 10, offset: 20 })
      expect(mockFindMany).toHaveBeenCalledWith('short_links', {
        where: [{ field: 'created_by', operator: '=', value: 'user-1' }],
        orderBy: ORDER,
        limit: 10,
        offset: 20,
      })
    })

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['an empty string', ''],
      ['a number', 7],
    ])('refuses createdBy passed as %s instead of listing everyone', async (_label, createdBy) => {
      const error = await rejection(createProvider().list({ createdBy } as never))
      expect(error.code).toBe('invalid_input')
      expect(mockFindMany).not.toHaveBeenCalled()
    })

    it('refuses non-object options', async () => {
      const error = await rejection(createProvider().list('user-1' as never))
      expect(error.code).toBe('invalid_input')
    })

    it.each([
      [{ limit: 1000 }, MAX_LIST_LIMIT, 0],
      [{ limit: 0 }, 1, 0],
      [{ limit: -3 }, 1, 0],
      [{ limit: Number.NaN, offset: Number.NaN }, DEFAULT_LIST_LIMIT, 0],
      [{ limit: Number.POSITIVE_INFINITY }, DEFAULT_LIST_LIMIT, 0],
      [{ limit: 2.9, offset: 4.2 }, 2, 4],
      [{ offset: -5 }, DEFAULT_LIST_LIMIT, 0],
      [{ limit: '10' as unknown as number }, DEFAULT_LIST_LIMIT, 0],
    ])('normalizes pagination %j to limit %i offset %i', async (options, limit, offset) => {
      await createProvider().list(options)
      expect(mockFindMany).toHaveBeenCalledWith(
        'short_links',
        expect.objectContaining({ limit, offset }),
      )
    })
  })

  describe('deactivate and delete', () => {
    it('deactivate flips active off by id', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider().deactivate('spring-sale')
      expect(mockUpdateById).toHaveBeenCalledWith('short_links', LINK_ID, {
        active: false,
        updated_at: expect.any(Date),
      })
    })

    it('delete removes the click rows, then the link', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider().delete('spring-sale')
      expect(mockDeleteMany).toHaveBeenCalledWith('short_link_clicks', [
        { field: 'link_id', operator: '=', value: LINK_ID },
      ])
      expect(mockDeleteById).toHaveBeenCalledWith('short_links', LINK_ID)
      expect(mockDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockDeleteById.mock.invocationCallOrder[0],
      )
    })

    it('delete leaves the clicks table alone with recordClicks: false', async () => {
      mockFindOne.mockResolvedValueOnce(makeRow())
      await createProvider({ recordClicks: false }).delete('spring-sale')
      expect(mockDeleteMany).not.toHaveBeenCalled()
      expect(mockDeleteById).toHaveBeenCalledWith('short_links', LINK_ID)
    })

    it.each(['deactivate', 'delete'] as const)(
      '%s throws not_found (404) for an unknown, malformed or case-mismatched code',
      async (method) => {
        const sut = createProvider()
        for (const code of ['unknown', 'x', 'bad/code']) {
          const error = await rejection(sut[method](code))
          expect(error.code).toBe('not_found')
          expect(error.statusCode).toBe(404)
        }
        mockFindOne.mockResolvedValueOnce(makeRow({ code: 'SPRING-SALE' }))
        expect((await rejection(sut[method]('spring-sale'))).code).toBe('not_found')
        expect(mockUpdateById).not.toHaveBeenCalled()
        expect(mockDeleteById).not.toHaveBeenCalled()
      },
    )
  })

  describe('configuration', () => {
    it.each([
      ['tableName', { tableName: 'links; DROP TABLE users' }],
      ['tableName', { tableName: '1links' }],
      ['tableName', { tableName: 'short-links' }],
      ['clicksTableName', { clicksTableName: 'clicks"' }],
    ])('rejects an unsafe %s', (_label, config) => {
      expect(() => createProvider(config)).toThrow(TypeError)
    })

    it.each([
      { codeLength: 5 },
      { codeLength: 65 },
      { codeLength: 7.5 },
      { maxAttempts: 0 },
      { maxAttempts: 21 },
    ])('rejects the out-of-range option %j', (config) => {
      expect(() => createProvider(config)).toThrow(RangeError)
    })

    it('the default provider is a lazily created database provider', () => {
      expect(provider.name).toBe('database')
      expect(typeof provider.resolve).toBe('function')
    })
  })
})
