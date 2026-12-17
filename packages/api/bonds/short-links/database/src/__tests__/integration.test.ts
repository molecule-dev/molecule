/**
 * Integration tests: the shipped `__setup__/short-links.sql` and every provider
 * method against real databases — SQLite (`@molecule/api-database-sqlite`) and
 * Postgres (`@molecule/api-database-pglite`) — through `@molecule/api-database`.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type DatabasePool,
  type DataStore,
  findMany,
  query,
  setPool,
  setStore,
  updateById,
} from '@molecule/api-database'
import {
  createMigrator as createPgliteMigrator,
  createPool as createPglitePool,
  createStore as createPgliteStore,
} from '@molecule/api-database-pglite'
import {
  createMigrator as createSqliteMigrator,
  createPool as createSqlitePool,
  createStore as createSqliteStore,
} from '@molecule/api-database-sqlite'
import { type ShortLink, ShortLinkError } from '@molecule/api-short-links'

import { createProvider } from '../provider.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{ randomBytes: typeof randomBytes }>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))

/** A real database the provider runs against. */
interface Backend {
  name: string
  start(): Promise<{ pool: DatabasePool; store: DataStore }>
}

const backends: Backend[] = [
  {
    name: 'SQLite',
    async start() {
      // One in-memory database shared by the migrator and the pool.
      process.env.SQLITE_PATH = ':memory:'
      const pool = createSqlitePool()
      await createSqliteMigrator(SETUP_DIR, { namespace: 'short-links' })()
      return { pool, store: createSqliteStore(pool) }
    },
  },
  {
    name: 'Postgres (PGlite)',
    async start() {
      const pool = createPglitePool({ dataDir: 'memory://' })
      await createPgliteMigrator(SETUP_DIR, pool)()
      return { pool, store: createPgliteStore(pool) }
    },
  },
]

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

/** Click-table row as stored. */
interface ClickRow {
  link_id: string
  referrer: string | null
  user_agent: string | null
  country: string | null
}

describe.each(backends)('database short-links provider on $name', (backend) => {
  let pool: DatabasePool
  const shortLinks = createProvider()

  /**
   * Reads the click rows of a link.
   *
   * @param link - The link.
   * @returns Its click rows.
   */
  const clicksOf = (link: ShortLink): Promise<ClickRow[]> =>
    findMany<ClickRow>('short_link_clicks', {
      where: [{ field: 'link_id', operator: '=', value: link.id }],
    })

  beforeAll(async () => {
    const started = await backend.start()
    pool = started.pool
    setPool(started.pool)
    setStore(started.store)
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await query('DELETE FROM short_link_clicks')
    await query('DELETE FROM short_links')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('creates a link and reads it back unchanged', async () => {
    const expiresAt = new Date(Date.now() + 3_600_000)
    const created = await shortLinks.create({
      targetUrl: 'https://example.com/sale?utm_source=news&q=a%20b#top',
      title: 'Spring sale',
      createdBy: 'user-1',
      expiresAt,
      metadata: { campaign: 'spring', nested: { list: [1, 'two', null] } },
    })

    expect(created.code).toMatch(/^[0-9A-Za-z]{7}$/)
    expect(created).toMatchObject({
      targetUrl: 'https://example.com/sale?utm_source=news&q=a%20b#top',
      title: 'Spring sale',
      createdBy: 'user-1',
      clicks: 0,
      active: true,
      expiresAt: expiresAt.toISOString(),
    })
    await expect(shortLinks.getByCode(created.code)).resolves.toEqual(created)
  })

  it('stores SQL-looking input verbatim as data (every value is a parameter)', async () => {
    const payload = "'); DROP TABLE short_links; --"
    const created = await shortLinks.create({
      targetUrl: `https://example.com/${encodeURIComponent(payload)}`,
      title: payload,
      createdBy: "user' OR '1'='1",
      metadata: { note: payload },
    })
    const read = await shortLinks.getByCode(created.code)
    expect(read).toMatchObject({ title: payload, createdBy: "user' OR '1'='1" })
    expect(read?.metadata).toEqual({ note: payload })
    await expect(shortLinks.list({ createdBy: 'user-1' })).resolves.toEqual([])
    await expect(shortLinks.getByCode("x' OR '1'='1")).resolves.toBeNull()
  })

  it('generates distinct random codes', async () => {
    const codes = new Set<string>()
    for (let index = 0; index < 25; index++) {
      codes.add((await shortLinks.create({ targetUrl: 'https://example.com/' })).code)
    }
    expect(codes.size).toBe(25)
  })

  it('answers a taken custom code with code_taken from the real unique constraint', async () => {
    await shortLinks.create({ targetUrl: 'https://example.com/a', code: 'launch-day' })
    const error = await rejection(
      shortLinks.create({ targetUrl: 'https://example.com/b', code: 'launch-day' }),
    )
    expect(error.code).toBe('code_taken')
    expect(error.statusCode).toBe(409)
    expect((await shortLinks.getByCode('launch-day'))?.targetUrl).toBe('https://example.com/a')
  })

  it('retries a generated code that collides with an existing one', async () => {
    // Byte 10 maps to 'A': the first generated code is forced to 'AAAAAAA'.
    await shortLinks.create({ targetUrl: 'https://example.com/a', code: 'AAAAAAA' })
    vi.mocked(randomBytes).mockClear()
    vi.mocked(randomBytes).mockImplementationOnce(() => Buffer.alloc(14, 10))

    const second = await shortLinks.create({ targetUrl: 'https://example.com/b' })
    // One draw for the forced 'AAAAAAA' that collided, one real draw for the retry.
    expect(vi.mocked(randomBytes)).toHaveBeenCalledTimes(2)
    expect(second.code).not.toBe('AAAAAAA')
    expect(second.code).toMatch(/^[0-9A-Za-z]{7}$/)
    expect((await shortLinks.getByCode('AAAAAAA'))?.targetUrl).toBe('https://example.com/a')
    expect((await shortLinks.getByCode(second.code))?.targetUrl).toBe('https://example.com/b')
  })

  it('rejects unsafe targets and writes nothing', async () => {
    for (const targetUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
    ]) {
      expect((await rejection(shortLinks.create({ targetUrl }))).code).toBe('invalid_target_url')
    }
    await expect(shortLinks.list()).resolves.toEqual([])
  })

  it('counts concurrent resolves atomically and records one click row each', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/' })
    const results = await Promise.all(
      Array.from({ length: 25 }, () => shortLinks.resolve(link.code, { country: 'nz' })),
    )

    expect(results.every((result) => result?.targetUrl === 'https://example.com/')).toBe(true)
    expect((await shortLinks.getByCode(link.code))?.clicks).toBe(25)
    const clicks = await clicksOf(link)
    expect(clicks).toHaveLength(25)
    expect(clicks.every((click) => click.country === 'NZ')).toBe(true)
  })

  it('returns the updated count and stores sanitized click details', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/' })
    const resolved = await shortLinks.resolve(link.code, {
      referrer: 'https://news.example/\r\nX-Evil: 1',
      userAgent: 'Mozilla/5.0',
      country: 'xx1',
    })

    expect(resolved?.clicks).toBe(1)
    expect(Date.parse(resolved?.updatedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(link.updatedAt))
    expect(await clicksOf(link)).toEqual([
      expect.objectContaining({
        link_id: link.id,
        referrer: 'https://news.example/X-Evil: 1',
        user_agent: 'Mozilla/5.0',
        country: null,
      }),
    ])
  })

  it('resolves a link whose expiry is still ahead (the SQL time comparison holds)', async () => {
    const link = await shortLinks.create({
      targetUrl: 'https://example.com/',
      expiresAt: new Date(Date.now() + 60_000),
    })
    expect((await shortLinks.resolve(link.code))?.clicks).toBe(1)
  })

  it('does not resolve or count a deactivated link, but still reads it', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/' })
    await shortLinks.resolve(link.code)
    await shortLinks.deactivate(link.code)

    await expect(shortLinks.resolve(link.code)).resolves.toBeNull()
    expect(await shortLinks.getByCode(link.code)).toMatchObject({ active: false, clicks: 1 })
    expect(await clicksOf(link)).toHaveLength(1)
  })

  it('does not resolve or count an expired link', async () => {
    const link = await shortLinks.create({
      targetUrl: 'https://example.com/',
      expiresAt: new Date(Date.now() + 60_000),
    })
    await updateById('short_links', link.id, { expires_at: new Date(Date.now() - 1000) })

    await expect(shortLinks.resolve(link.code)).resolves.toBeNull()
    expect((await shortLinks.getByCode(link.code))?.clicks).toBe(0)
    expect(await clicksOf(link)).toHaveLength(0)
  })

  it('refuses to resolve a stored target that is not http(s)', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/' })
    await updateById('short_links', link.id, { target_url: 'javascript:alert(1)' })
    await expect(shortLinks.resolve(link.code)).resolves.toBeNull()
    expect((await shortLinks.getByCode(link.code))?.clicks).toBe(0)
  })

  it('returns null for unknown and malformed codes', async () => {
    await expect(shortLinks.resolve('missing')).resolves.toBeNull()
    await expect(shortLinks.resolve('../../etc')).resolves.toBeNull()
  })

  it('keeps codes case-sensitive', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/', code: 'MixedCase' })
    await expect(shortLinks.getByCode('mixedcase')).resolves.toBeNull()
    await expect(shortLinks.resolve('MIXEDCASE')).resolves.toBeNull()
    expect((await shortLinks.getByCode('MixedCase'))?.id).toBe(link.id)
  })

  it('lists newest first, scoped by owner, with pagination', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.parse('2026-12-01T00:00:00.000Z')
    const created: ShortLink[] = []
    for (let index = 0; index < 5; index++) {
      vi.setSystemTime(start + index * 1000)
      created.push(
        await shortLinks.create({
          targetUrl: `https://example.com/${index}`,
          createdBy: index % 2 === 0 ? 'owner-a' : 'owner-b',
        }),
      )
    }
    vi.useRealTimers()

    const codes = (links: ShortLink[]): string[] => links.map((link) => link.code)
    expect(codes(await shortLinks.list())).toEqual(codes([...created].reverse()))
    expect(codes(await shortLinks.list({ createdBy: 'owner-a' }))).toEqual(
      codes([created[4], created[2], created[0]]),
    )
    expect(codes(await shortLinks.list({ createdBy: 'owner-b' }))).toEqual(
      codes([created[3], created[1]]),
    )
    expect(codes(await shortLinks.list({ limit: 2, offset: 1 }))).toEqual(
      codes([created[3], created[2]]),
    )
    await expect(shortLinks.list({ createdBy: 'nobody' })).resolves.toEqual([])
  })

  it('deletes a link with its click rows, then reports not_found', async () => {
    const link = await shortLinks.create({ targetUrl: 'https://example.com/' })
    await shortLinks.resolve(link.code)
    await shortLinks.resolve(link.code)

    await shortLinks.delete(link.code)
    await expect(shortLinks.getByCode(link.code)).resolves.toBeNull()
    expect(await clicksOf(link)).toHaveLength(0)
    expect((await rejection(shortLinks.delete(link.code))).code).toBe('not_found')
    expect((await rejection(shortLinks.deactivate(link.code))).code).toBe('not_found')
  })
})
