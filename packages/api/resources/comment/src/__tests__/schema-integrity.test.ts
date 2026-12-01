import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { DatabasePool } from '@molecule/api-database'
import { findMany, setPool, setStore } from '@molecule/api-database'
import * as pg from '@molecule/api-database-pglite'
import * as sqlite from '@molecule/api-database-sqlite'

import { getUnseenCount, markSeen } from '../../../activity-feed/src/service.js'
import {
  createApiKey,
  recordApiKeyUse,
  revokeApiKey,
  verifyApiKey,
} from '../../../api-key/src/service.js'
import {
  issueToken,
  listTokens,
  recordTokenUse,
  rotateToken,
  verifyToken,
} from '../../../device-auth-token/src/service.js'
import { computeStreak, createEntryForOwner } from '../../../journal-entry/src/service.js'

const resources = join(import.meta.dirname, '../../..')
const setupFiles = [
  'activity-feed/activity-feeds',
  'address/addresses',
  'ai-conversation/conversations',
  'api-key/api_keys',
  'article/articles',
  'article/articles_position',
  'article/articles_status',
  'booking/bookings',
  'bookmark/bookmarks',
  'cart/carts',
  'comment/comments',
  'comment/comment_numbers',
  'course/courses',
  'device-auth-token/device_auth_tokens',
  'device/devices',
  'event-type/event_types',
  'feature-flag/feature_flags',
  'firmware/firmware',
  'follow/follows',
  'forum-thread/forum_threads',
  'grade/grades',
  'inventory/inventory',
  'invoice/invoices',
  'journal-entry/journal_entries',
  'medication/medications',
]

const userId = randomUUID()
const externalSubject = 'identity-provider:account'
const projectId = randomUUID()
const articleId = randomUUID()
const cartId = randomUUID()
const courseId = randomUUID()
const moduleId = randomUUID()
const flagId = randomUUID()
const firmwareId = randomUUID()
const rolloutId = randomUUID()
const medicationId = randomUUID()

const nullablePrimaryKeys = [
  [
    'activities',
    'id',
    { actorId: userId, action: 'updated', resourceType: 'article', resourceId: articleId },
  ],
  ['activity_seen_status', 'userId', { lastSeenActivityId: randomUUID() }],
  [
    'addresses',
    'id',
    {
      userId,
      recipientName: 'Demo',
      line1: '1 Place',
      city: 'Demo',
      postalCode: '1234',
      countryIso: 'EE',
    },
  ],
  ['conversations', 'id', { projectId }],
  ['articles', 'id', { authorId: userId, slug: 'test-article', title: 'Title', body: 'Body' }],
  ['article_tags', 'id', { articleId, tag: 'tag' }],
  [
    'bookings',
    'id',
    {
      userId: externalSubject,
      resourceType: 'table',
      resourceId: 'desk',
      startTime: '2026-01-01T10:00:00Z',
      endTime: '2026-01-01T11:00:00Z',
      duration: 60,
    },
  ],
  ['bookmarks', 'id', { userId, resourceType: 'article', resourceId: articleId }],
  ['carts', 'id', { userId: externalSubject }],
  ['cart_items', 'id', { cartId, productId: 'item', name: 'Item', price: 0 }],
  ['comments', 'id', { resourceType: 'article', resourceId: articleId, body: 'Comment' }],
  ['courses', 'id', { org_id: projectId, title: 'Course', created_by: userId }],
  ['course_modules', 'id', { course_id: courseId, title: 'Module' }],
  ['course_module_items', 'id', { module_id: moduleId, kind: 'reading' }],
  ['course_enrollments', 'id', { course_id: courseId, user_id: userId }],
  ['firmware_versions', 'id', { owner_id: userId, version: '1', device_type: 'sensor' }],
  ['firmware_rollouts', 'id', { owner_id: userId, firmware_id: firmwareId }],
  [
    'firmware_update_tasks',
    'id',
    { rollout_id: rolloutId, firmware_id: firmwareId, device_id: randomUUID() },
  ],
  ['follows', 'id', { followerId: userId, targetType: 'article', targetId: articleId }],
  [
    'grades',
    'id',
    {
      enrollmentId: randomUUID(),
      assignmentId: randomUUID(),
      userId,
      courseId,
      scorePoints: 1,
      maxPoints: 1,
    },
  ],
  ['inventory_stock', 'id', { productId: 'item' }],
  [
    'inventory_reservations',
    'id',
    { productId: 'item', quantity: 1, orderId: 'order', userId: externalSubject },
  ],
  ['inventory_movements', 'id', { productId: 'item', type: 'adjustment', quantity: -1 }],
  ['journal_entries', 'id', { user_id: userId, body: 'Entry' }],
  ['mood_entries', 'id', { user_id: userId, score: 3 }],
] as const

const validRows: ReadonlyMap<string, Record<string, unknown>> = new Map(
  nullablePrimaryKeys.map(([table, , values]) => [table, values]),
)

const expectedIndexes = [
  ['idx_activities_resource', 'activities', ['resourceType', 'resourceId', 'createdAt']],
  ['conversations_projectId_index', 'conversations', ['projectId']],
  ['idx_bookings_userId', 'bookings', ['userId', 'startTime']],
  ['idx_bookings_resource', 'bookings', ['resourceType', 'resourceId', 'startTime']],
  ['idx_bookmarks_user_created', 'bookmarks', ['userId', 'createdAt']],
  ['cart_items_cartId_idx', 'cart_items', ['cartId', 'createdAt']],
  ['device_auth_tokens_device_created_index', 'device_auth_tokens', ['device_id', 'created_at']],
  ['devices_userId_createdAt_index', 'devices', ['userId', 'createdAt']],
  ['devices_userId_updatedAt_index', 'devices', ['userId', 'updatedAt']],
  [
    'feature_flag_targeting_rules_flag_priority_index',
    'feature_flag_targeting_rules',
    ['flag_id', 'priority'],
  ],
  ['idx_firmware_versions_owner_device_type', 'firmware_versions', ['owner_id', 'device_type']],
  ['idx_firmware_rollouts_firmware', 'firmware_rollouts', ['firmware_id']],
  ['idx_firmware_tasks_rollout_device', 'firmware_update_tasks', ['rollout_id', 'device_id']],
  ['idx_firmware_tasks_firmware', 'firmware_update_tasks', ['firmware_id']],
  ['forum_replies_thread_created_index', 'forum_replies', ['thread_id', 'created_at']],
  ['idx_inventory_movements_product_created', 'inventory_movements', ['productId', 'createdAt']],
] as const

const obsoleteIndexes = [
  'idx_bookmarks_user',
  'devices_userId_index',
  'feature_flags_user_id_index',
  'feature_flag_targeting_rules_flag_id_index',
  'feature_flag_targeting_rules_priority_index',
  'idx_firmware_tasks_rollout',
  'idx_follows_follower',
  'forum_replies_thread_id_index',
  'idx_grades_enrollmentId',
]

function insert(pool: DatabasePool, table: string, row: Readonly<Record<string, unknown>>) {
  const columns = Object.keys(row).map((name) => `"${name}"`)
  const params = columns.map((_, index) => `$${index + 1}`)
  return pool.query<{ id: string }>(
    `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${params.join(', ')}) RETURNING *`,
    Object.values(row),
  )
}

describe.each(['sqlite', 'postgresql'] as const)('%s resource schema integrity', (dialect) => {
  const dir = mkdtempSync(join(tmpdir(), 'mol-resource-schema-'))
  const dbPath = join(dir, 'test.db')
  let pool: DatabasePool

  beforeAll(async () => {
    vi.stubEnv('SQLITE_PATH', dbPath)
    const postgres = dialect === 'postgresql' ? pg.createPool({ dataDir: 'memory://' }) : undefined
    pool = postgres ?? sqlite.createPool({ path: dbPath })
    setPool(pool)
    setStore(postgres ? pg.createStore(pool) : sqlite.createStore(pool))

    writeFileSync(join(dir, '00_projects.sql'), 'CREATE TABLE projects (id UUID PRIMARY KEY);')
    setupFiles.forEach((path, index) => {
      const [pkg, file] = path.split('/')
      copyFileSync(
        join(resources, pkg, 'src/__setup__', `${file}.sql`),
        join(dir, `01_${String(index).padStart(2, '0')}_${file}.sql`),
      )
    })
    await (postgres ? pg.createMigrator(dir, postgres) : sqlite.createMigrator(dir))()

    await insert(pool, 'projects', { id: projectId })
    await insert(pool, 'articles', {
      id: articleId,
      authorId: userId,
      slug: 'reference',
      title: 'Article',
      body: 'Body',
    })
    await insert(pool, 'carts', { id: cartId, userId })
    await insert(pool, 'courses', {
      id: courseId,
      org_id: projectId,
      title: 'Course',
      created_by: userId,
    })
    await insert(pool, 'course_modules', { id: moduleId, course_id: courseId, title: 'Module' })
    await insert(pool, 'feature_flags', { id: flagId, user_id: userId, key: 'demo', name: 'Demo' })
    await insert(pool, 'firmware_versions', {
      id: firmwareId,
      owner_id: userId,
      version: '1',
      device_type: 'sensor',
    })
    await insert(pool, 'firmware_rollouts', {
      id: rolloutId,
      owner_id: userId,
      firmware_id: firmwareId,
    })
    await insert(pool, 'medications', {
      id: medicationId,
      owner_id: userId,
      name: 'Medicine',
      dosage: '1',
    })
  }, 30_000)

  afterAll(async () => {
    try {
      await pool?.end()
    } finally {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(nullablePrimaryKeys)(
    'rejects explicit NULL primary keys on %s',
    async (table, key, values) => {
      await expect(insert(pool, table, { ...values, [key]: null })).rejects.toThrow(/not.null/i)
    },
  )

  it.each(expectedIndexes)('indexes %s in query order', async (name, table, columns) => {
    const sql =
      dialect === 'sqlite'
        ? 'SELECT name FROM pragma_index_xinfo($1) WHERE key = 1 ORDER BY seqno'
        : `SELECT attribute.attname AS name
         FROM pg_index
         JOIN pg_class ON pg_class.oid = pg_index.indexrelid
         JOIN LATERAL unnest(pg_index.indkey) WITH ORDINALITY AS key(attnum, seq) ON true
         JOIN pg_attribute AS attribute
           ON attribute.attrelid = pg_index.indrelid AND attribute.attnum = key.attnum
         WHERE pg_class.relname = $1 AND pg_index.indrelid = to_regclass($2)
         ORDER BY key.seq`
    const { rows } = await pool.query<{ name: string }>(
      sql,
      dialect === 'sqlite' ? [name] : [name, table],
    )
    expect(rows.map((row) => row.name)).toEqual(columns)
  })

  it('omits replaced and redundant index prefixes', async () => {
    const sql =
      dialect === 'sqlite'
        ? "SELECT name FROM sqlite_schema WHERE type = 'index'"
        : 'SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()'
    const { rows } = await pool.query<{ name: string }>(sql)
    for (const obsolete of obsoleteIndexes) {
      expect(rows.map((row) => row.name)).not.toContain(obsolete)
    }
  })

  const invalidRows: ReadonlyArray<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['article_tags', { articleId, tag: 'check' }, { position: -1 }],
    ['bookings', validRows.get('bookings')!, { duration: 0, status: 'invalid', userId: '' }],
    ['carts', validRows.get('carts')!, { userId: '' }],
    ['cart_items', validRows.get('cart_items')!, { price: -1, quantity: 0 }],
    ['courses', validRows.get('courses')!, { status: 'invalid' }],
    ['course_module_items', validRows.get('course_module_items')!, { kind: 'invalid' }],
    [
      'course_enrollments',
      validRows.get('course_enrollments')!,
      { role: 'invalid', status: 'invalid' },
    ],
    [
      'event_types',
      { owner_id: userId, name: 'Demo', slug: 'event' },
      {
        duration_minutes: 4,
        location_kind: 'invalid',
        buffer_before_minutes: -1,
        buffer_after_minutes: 241,
        min_notice_minutes: 10081,
        max_per_day: 0,
      },
    ],
    [
      'feature_flags',
      { user_id: userId, key: 'check', name: 'Demo' },
      { flag_type: 'invalid', rollout_percentage: 101, state: 'invalid', stale_days: -1 },
    ],
    [
      'feature_flag_targeting_rules',
      { flag_id: flagId, attribute: 'country', operator: 'equal' },
      { priority: 10001 },
    ],
    [
      'firmware_versions',
      validRows.get('firmware_versions')!,
      { file_size: -1, status: 'invalid' },
    ],
    [
      'firmware_rollouts',
      validRows.get('firmware_rollouts')!,
      {
        strategy: 'invalid',
        status: 'invalid',
        target_count: -1,
        completed_count: -1,
        failed_count: -1,
        progress_percent: 101,
      },
    ],
    ['firmware_update_tasks', validRows.get('firmware_update_tasks')!, { status: 'invalid' }],
    [
      'forum_threads',
      { author_id: userId, title: 'Demo', body: 'Body', slug: 'demo' },
      { status: 'invalid', reply_count: -1, view_count: -1 },
    ],
    [
      'forum_votes',
      { user_id: userId, target_type: 'thread', target_id: articleId, value: -1 },
      { target_type: 'invalid', value: 0 },
    ],
    ['grades', validRows.get('grades')!, { scorePoints: 2, maxPoints: 0 }],
    ['inventory_stock', { productId: 'stock' }, { total: -1, reserved: 1, lowStockThreshold: -1 }],
    [
      'inventory_reservations',
      validRows.get('inventory_reservations')!,
      { quantity: 0, userId: '' },
    ],
    ['inventory_movements', validRows.get('inventory_movements')!, { type: 'invalid' }],
    [
      'invoices',
      { user_id: userId, client_id: 'client', number: '1' },
      { status: 'invalid', tax_rate: 101, amount_paid: -1 },
    ],
    ['journal_entries', validRows.get('journal_entries')!, { word_count: -1 }],
    ['mood_entries', validRows.get('mood_entries')!, { score: 6 }],
    ['medications', { owner_id: userId, name: 'Medicine', dosage: '1' }, { frequency: 'invalid' }],
    ['medication_logs', { medication_id: medicationId, owner_id: userId }, { status: 'invalid' }],
  ]

  it.each(invalidRows)(
    'enforces value and lifecycle checks on %s',
    async (table, values, malformed) => {
      for (const [field, value] of Object.entries(malformed)) {
        await expect(insert(pool, table, { ...values, [field]: value })).rejects.toThrow(
          /check constraint/i,
        )
      }
      await expect(insert(pool, table, values)).resolves.toMatchObject({
        rows: [expect.objectContaining({ id: expect.any(String) })],
      })
    },
  )

  it('rejects orphaned rollout and task references', async () => {
    const absent = randomUUID()
    await expect(
      insert(pool, 'firmware_rollouts', { owner_id: userId, firmware_id: absent }),
    ).rejects.toThrow(/foreign key/i)
    const task = { rollout_id: rolloutId, firmware_id: firmwareId, device_id: randomUUID() }
    await expect(
      insert(pool, 'firmware_update_tasks', { ...task, firmware_id: absent }),
    ).rejects.toThrow(/foreign key/i)
    await expect(
      insert(pool, 'firmware_update_tasks', { ...task, rollout_id: absent }),
    ).rejects.toThrow(/foreign key/i)
  })

  it('requires an explicitly allocated positive comment number', async () => {
    const commentId = randomUUID()
    await insert(pool, 'comments', {
      id: commentId,
      resourceType: 'article',
      resourceId: articleId,
      body: 'Numbered comment',
    })
    await expect(insert(pool, 'comment_numbers', { number: null, commentId })).rejects.toThrow(
      /not.null/i,
    )
    await expect(insert(pool, 'comment_numbers', { number: 0, commentId })).rejects.toThrow(
      /check constraint/i,
    )
    await expect(insert(pool, 'comment_numbers', { number: 1, commentId })).resolves.toMatchObject({
      rows: [{ number: 1, commentId }],
    })
  })

  it('updates the existing activity cursor using its user primary key', async () => {
    const activity = {
      actorId: userId,
      action: 'updated',
      resourceType: 'article',
      resourceId: articleId,
    }
    const first = randomUUID()
    const second = randomUUID()
    await insert(pool, 'activities', { ...activity, id: first, createdAt: '2026-01-01T10:00:00Z' })
    await insert(pool, 'activities', { ...activity, id: second, createdAt: '2026-01-01T11:00:00Z' })
    await markSeen(userId, first)
    expect(await getUnseenCount(userId)).toBe(1)
    await markSeen(userId, second)
    expect(await getUnseenCount(userId)).toBe(0)
  })

  it('distinguishes default stock from each variant and rejects duplicate defaults', async () => {
    const stock = { productId: 'fan' }
    await insert(pool, 'inventory_stock', stock)
    await insert(pool, 'inventory_stock', { ...stock, variantId: '' })
    await insert(pool, 'inventory_stock', { ...stock, variantId: 'red' })
    await insert(pool, 'inventory_stock', { ...stock, variantId: 'blue' })
    await expect(insert(pool, 'inventory_stock', stock)).rejects.toThrow(/unique constraint/i)
    await expect(insert(pool, 'inventory_stock', { ...stock, variantId: 'blue' })).rejects.toThrow(
      /unique constraint/i,
    )
  })

  it('keeps flag keys unique within project-less environments too', async () => {
    const flag = { user_id: userId, key: 'payments', name: 'Payments' }
    await insert(pool, 'feature_flags', flag)
    await insert(pool, 'feature_flags', { ...flag, environment: 'staging' })
    await insert(pool, 'feature_flags', { ...flag, project_id: projectId })
    await insert(pool, 'feature_flags', { ...flag, user_id: randomUUID() })
    await expect(insert(pool, 'feature_flags', flag)).rejects.toThrow(/unique constraint/i)
    await expect(insert(pool, 'feature_flags', { ...flag, project_id: projectId })).rejects.toThrow(
      /unique constraint/i,
    )
  })

  it('uses the setup schema for hashed token issuance, verification, tracking, and revocation', async () => {
    const key = await createApiKey({ user_id: userId, name: 'Build', scopes: ['read'] })
    expect(await verifyApiKey(key.plaintext)).toMatchObject({
      id: key.apiKey.id,
      user_id: userId,
      scopes: ['read'],
    })
    await recordApiKeyUse(key.apiKey.id)
    expect((await verifyApiKey(key.plaintext))?.last_used_at).toBeInstanceOf(Date)
    await revokeApiKey(key.apiKey.id)
    expect(await verifyApiKey(key.plaintext)).toBeNull()

    const device = randomUUID()
    const issued = await issueToken({ device_id: device, scopes: ['read'] })
    expect(await listTokens(device)).toEqual([expect.objectContaining({ id: issued.token.id })])
    await recordTokenUse(issued.token.id, '127.0.0.1')
    expect(await verifyToken(issued.plaintext)).toMatchObject({ last_used_ip: '127.0.0.1' })
    const replacement = await rotateToken(issued.token.id)
    expect(await verifyToken(issued.plaintext)).toBeNull()
    expect(await verifyToken(replacement.plaintext)).toMatchObject({
      device_id: device,
      scopes: ['read'],
    })
  })

  it('renames legacy token columns without discarding existing credentials', async () => {
    const legacy = mkdtempSync(join(tmpdir(), 'mol-legacy-tokens-'))
    const legacyPath = join(legacy, 'tokens.db')
    const postgres = dialect === 'postgresql' ? pg.createPool({ dataDir: 'memory://' }) : undefined
    const legacyPool = postgres ?? sqlite.createPool({ path: legacyPath })
    const migrate = postgres ? pg.createMigrator(legacy, postgres) : sqlite.createMigrator(legacy)
    vi.stubEnv('SQLITE_PATH', legacyPath)
    setPool(legacyPool)
    setStore(postgres ? pg.createStore(legacyPool) : sqlite.createStore(legacyPool))
    try {
      const schemas = [
        {
          pkg: 'api-key',
          table: 'api_keys',
          owner: 'userId',
          otherColumns: '"name" TEXT NOT NULL,',
          verify: verifyApiKey,
        },
        {
          pkg: 'device-auth-token',
          table: 'device_auth_tokens',
          owner: 'deviceId',
          otherColumns: '"lastUsedIp" TEXT,',
          verify: verifyToken,
        },
      ]
      const plaintext = 'legacy-test-credential'
      const hashedToken = createHash('sha256').update(plaintext).digest('hex')

      for (const { table, owner, otherColumns } of schemas) {
        writeFileSync(
          join(legacy, `${table}.sql`),
          `
          CREATE TABLE IF NOT EXISTS "${table}" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "${owner}" UUID NOT NULL,
            ${otherColumns}
            "hashedToken" TEXT NOT NULL UNIQUE,
            "masked" TEXT NOT NULL,
            "scopes" JSONB NOT NULL DEFAULT '[]',
            "lastUsedAt" TIMESTAMPTZ,
            "expiresAt" TIMESTAMPTZ,
            "revokedAt" TIMESTAMPTZ,
            "version" INTEGER NOT NULL DEFAULT 1
          );
          CREATE INDEX IF NOT EXISTS "${table}_${owner}_index" ON "${table}" ("${owner}");
        `,
        )
      }
      await migrate()

      for (const { pkg, table, owner } of schemas) {
        await insert(legacyPool, table, {
          id: randomUUID(),
          [owner]: userId,
          hashedToken,
          masked: 'masked',
          ...(pkg === 'api-key' ? { name: 'Existing key' } : { lastUsedIp: '127.0.0.1' }),
        })
        copyFileSync(
          join(resources, pkg, 'sql/upgrade-legacy-columns.sql'),
          join(legacy, `00_upgrade_${table}.sql`),
        )
        copyFileSync(
          join(resources, pkg, 'src/__setup__', `${table}.sql`),
          join(legacy, `${table}.sql`),
        )
      }
      await migrate()
      // An ordinary restart must leave the upgrade observed in the migration ledger.
      await migrate()
      for (const { verify } of schemas) {
        expect(await verify(plaintext)).toMatchObject({
          hashed_token: hashedToken,
          masked: 'masked',
        })
      }
      expect(await verifyToken(plaintext)).toMatchObject({
        last_used_ip: '127.0.0.1',
        device_id: userId,
      })
      expect(await verifyApiKey(plaintext)).toMatchObject({ name: 'Existing key', user_id: userId })
    } finally {
      setPool(pool)
      setStore(dialect === 'postgresql' ? pg.createStore(pool) : sqlite.createStore(pool))
      vi.stubEnv('SQLITE_PATH', dbPath)
      await legacyPool.end()
      rmSync(legacy, { recursive: true, force: true })
    }
  }, 30_000)

  it('counts unique UTC journal days and reuses a mood only on the same UTC day', async () => {
    const owner = randomUUID()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-04-04T23:58:00Z'))
      await createEntryForOwner(owner, { body: 'Yesterday', mood: 'low' })

      vi.setSystemTime(new Date('2026-04-05T00:02:00Z'))
      await createEntryForOwner(owner, { body: 'First today', mood: 'neutral' })
      await createEntryForOwner(owner, { body: 'Second today', mood: 'radiant' })
      await createEntryForOwner(randomUUID(), { body: 'Different author' })

      expect(await computeStreak(owner)).toBe(2)
      const moods = await findMany<{ score: number }>('mood_entries', {
        where: [{ field: 'user_id', operator: '=', value: owner }],
        orderBy: [{ field: 'recorded_at', direction: 'asc' }],
      })
      expect(moods.map((mood) => mood.score)).toEqual([2, 5])
    } finally {
      vi.useRealTimers()
    }
  })
})
