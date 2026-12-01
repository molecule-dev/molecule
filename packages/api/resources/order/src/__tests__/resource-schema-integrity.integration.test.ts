import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import { deletePage } from '../../../wiki-page/src/service.js'

const setupFiles = [
  'meeting/meetings',
  'message/messages',
  'notification/notifications',
  'notifications-preferences/notifications_preferences',
  'order/orders',
  'order/orders_position',
  'payment-method/payment_methods',
  'payment/payments',
  'user/users',
  'user/usersSecrets',
  'product/products',
  'project/projects',
  'property/properties',
  'reaction/reactions',
  'reputation/badges',
  'review/reviews',
  'room-type/room-types',
  'share/resource-share-links',
  'share/resource-shares',
  'status-page/services',
  'status-page/checks',
  'status-page/incidents',
  'status-page/uptimeWindows',
  'streak/streaks',
  'subscriber/subscribers',
  'tag/tags',
  'task/tasks',
  'template/resource-templates',
  'thread/threads',
  'trash/trashedItems',
  'version-history/versions',
  'wiki-page/wiki_pages',
  'workspace/workspaces',
]

let dir: string
let pool: ReturnType<typeof createPool> | undefined

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mol-resource-schema-'))
  setupFiles.forEach((file, index) => {
    const [resource, name] = file.split('/')
    copyFileSync(
      new URL(`../../../${resource}/src/__setup__/${name}.sql`, import.meta.url),
      join(dir, `${String(index).padStart(2, '0')}_${name}.sql`),
    )
  })

  const path = join(dir, 'app.db')
  const previous = process.env.SQLITE_PATH
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  process.env.SQLITE_PATH = path
  try {
    await createMigrator(dir)()
  } finally {
    log.mockRestore()
    if (previous === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previous
  }
  pool = createPool({ path })
})

afterAll(async () => {
  await pool?.end()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function query<T = Record<string, unknown>>(sql: string, values: unknown[] = []) {
  if (!pool) throw new Error('Resource schema database is unavailable')
  return pool.query<T>(sql, values)
}

describe('SQLite primary-key constraints from the resource setup files', () => {
  const tables = [
    'message_threads',
    'messages',
    'notifications',
    'notification_preferences',
    'orders',
    'order_items',
    'order_events',
    'payment_methods',
    'products',
    'product_variants',
    'projects',
    'properties',
    'property_units',
    'property_photos',
    'property_amenities',
    'reactions',
    'reviews',
    'room_types',
    'resource-share-links',
    'resource-shares',
    'streaks',
    'subscribers',
    'tags',
    'resource_tags',
    'resource-templates',
    'threads',
    'thread_messages',
    'trashedItems',
    'versions',
    'workspaces',
    'workspace_invites',
  ]

  it.each([...tables.map((table) => [table, 'id']), ['notifications_preferences', 'userId']])(
    'rejects a null primary key on %s.%s',
    async (table, key) => {
      // SQLite considers a non-INTEGER PRIMARY KEY nullable without an explicit
      // constraint. The real table metadata tells us whether an insert can bypass it.
      const { rows } = await query(
        'SELECT pk, "notnull" AS required FROM pragma_table_info($1) WHERE name = $2',
        [table, key],
      )
      expect(rows).toEqual([{ pk: 1, required: 1 }])
    },
  )

  it('retains the generated UUID default but rejects explicit NULL', async () => {
    const inserted = await query<{ id: string }>(
      'INSERT INTO "tags" ("name", "slug") VALUES ($1, $2) RETURNING "id"',
      ['valid', 'test-valid'],
    )
    expect(inserted.rows[0].id).toBeTruthy()
    await expect(
      query('INSERT INTO "tags" ("id", "name", "slug") VALUES (NULL, $1, $2)', [
        'invalid',
        'test-invalid',
      ]),
    ).rejects.toThrow(/NOT NULL constraint failed: tags.id/)
  })
})

describe('indexes used by filters and foreign-key cascades', () => {
  async function indexKeys(index: string): Promise<string[]> {
    const { rows } = await query<{ name: string }>(
      'SELECT name FROM pragma_index_xinfo($1) WHERE "key" = 1 ORDER BY seqno',
      [index],
    )
    return rows.map(({ name }) => name)
  }

  it.each([
    ['message_threads', 'idx_message_threads_a', ['participantAId'], 'u'],
    ['payments', 'payments_platformKey_index', ['platformKey'], 'c'],
    ['property_amenities', 'idx_property_amenities_propertyId', ['propertyId'], 'u'],
    ['reactions', 'idx_reactions_resource', ['resourceType', 'resourceId'], 'u'],
    ['badges', 'badges_userId_index', ['userId'], 'u'],
    ['reviews', 'idx_reviews_resource', ['resourceType', 'resourceId'], 'u'],
    ['resource-shares', 'idx_resource_shares_resource', ['resourceType', 'resourceId'], 'u'],
    ['checks', 'checks_serviceId_index', ['serviceId'], 'c'],
    ['uptimeWindows', 'uptimeWindows_serviceId_index', ['serviceId'], 'c'],
    ['streaks', 'idx_streaks_user', ['user_id'], 'u'],
    ['resource_tags', 'idx_resource_tags_tag', ['tagId'], 'u'],
    ['resource-templates', 'idx_resource_templates_type', ['resourceType'], 'u'],
    ['thread_messages', 'idx_thread_messages_thread', ['threadId'], 'u'],
    ['trashedItems', 'idx_trashed_items_resource', ['resourceType', 'resourceId'], 'u'],
    ['versions', 'idx_versions_resource', ['resourceType', 'resourceId'], 'u'],
    ['wiki_pages', 'wiki_pages_space_id_index', ['space_id'], 'u'],
    ['workspace_members', 'idx_workspace_members_workspace', ['workspaceId'], 'pk'],
  ] as const)(
    'covers the leading keys on %s after dropping %s',
    async (table, dropped, prefix, origin) => {
      const { rows } = await query<{ name: string; origin: string }>(
        'SELECT name, origin FROM pragma_index_list($1) WHERE partial = 0',
        [table],
      )
      expect(rows.map(({ name }) => name)).not.toContain(dropped)
      const candidates = rows.filter((index) => index.origin === origin)
      const keys = await Promise.all(candidates.map((index) => indexKeys(index.name)))
      expect(keys.map((columns) => columns.slice(0, prefix.length))).toContainEqual(prefix)
    },
  )

  it.each([
    ['idx_projects_user_updated', ['userId', 'updatedAt']],
    ['idx_review_helpful_user', ['userId']],
    ['idx_thread_read_status_message', ['threadId', 'lastReadMessageId']],
    ['idx_thread_read_status_user', ['userId']],
    ['wiki_pages_parent_id_index', ['parent_id', 'space_id']],
  ])('creates %s for the actual filter or foreign-key columns', async (index, keys) => {
    expect(await indexKeys(index)).toEqual(keys)
  })

  it('can return the newest projects by owner using one ordered index', async () => {
    const { rows } = await query<{ detail: string }>(
      'EXPLAIN QUERY PLAN SELECT * FROM "projects" WHERE "userId" = $1 ORDER BY "updatedAt" DESC',
      ['owner'],
    )
    expect(rows.map(({ detail }) => detail)).toEqual([
      expect.stringContaining('idx_projects_user_updated'),
    ])
  })
})

describe('database checks on resource values and relationships', () => {
  beforeAll(async () => {
    await query(
      `INSERT INTO "meetings" ("id", "owner_id", "title") VALUES ('check', 'owner', 'Title')`,
    )
    await query(`
      INSERT INTO "message_threads" ("id", "participantAId", "participantBId")
      VALUES ('check', 'alice', 'bob')
    `)
    await query(`INSERT INTO "orders" ("id", "userId", "total") VALUES ('check', 'owner', -1)`)
    await query(`
      INSERT INTO "order_items" ("id", "orderId", "productId", "name", "price")
      VALUES ('check', 'check', 'product', 'Item', 0)
    `)
    await query(
      `INSERT INTO "order_events" ("id", "orderId", "status") VALUES ('check', 'check', 'pending')`,
    )
    await query(`
      INSERT INTO "payment_methods"
        ("id", "userId", "provider", "providerCustomerId", "providerPaymentMethodId", "last4", "brand", "expMonth", "expYear")
      VALUES ('check', 'owner', 'stripe', 'customer', 'method', '1234', 'card', 12, 2030)
    `)
    await query(
      `INSERT INTO "payments" ("id", "userId", "productId") VALUES ('check', 'owner', 'product')`,
    )
    await query(
      `INSERT INTO "products" ("id", "name", "slug") VALUES ('check', 'Product', 'product')`,
    )
    await query(
      `INSERT INTO "product_variants" ("id", "productId", "name") VALUES ('check', 'check', 'Variant')`,
    )
    await query(`INSERT INTO "users" ("id", "username") VALUES ('check', 'checked')`)
    await query(
      `INSERT INTO "projects" ("id", "userId", "name", "slug") VALUES ('check', 'check', 'Project', 'project')`,
    )
    await query(`
      INSERT INTO "properties" ("id", "name", "slug", "addressLine1", "city", "countryCode")
      VALUES ('check', 'Property', 'property', 'Street', 'City', 'US')
    `)
    await query(
      `INSERT INTO "property_units" ("id", "propertyId", "name") VALUES ('check', 'check', 'Unit')`,
    )
    await query(`
      INSERT INTO "reviews" ("id", "resourceType", "resourceId", "userId", "rating", "title", "body")
      VALUES ('check', 'product', 'check', 'reviewer', 5, 'Review', 'Body')
    `)
    await query(`
      INSERT INTO "room_types" ("id", "propertyId", "name", "capacity", "baseRateCents", "currency")
      VALUES ('check', 'check', 'Room', 1, 0, 'USD')
    `)
    await query(`
      INSERT INTO "resource-share-links" ("id", "resourceType", "resourceId", "slug", "role")
      VALUES ('check', 'document', 'shared', 'token', 'viewer')
    `)
    await query(`
      INSERT INTO "resource-shares" ("id", "resourceType", "resourceId", "principalType", "principalId", "role")
      VALUES ('check', 'document', 'shared', 'user', 'reader', 'viewer')
    `)
    await query(
      `INSERT INTO "services" ("id", "name", "url") VALUES ('check', 'API', 'https://example.test')`,
    )
    await query(
      `INSERT INTO "checks" ("id", "serviceId", "status") VALUES ('check', 'check', 'up')`,
    )
    await query(`
      INSERT INTO "incidents" ("id", "serviceId", "title", "severity", "status", "startedAt")
      VALUES ('check', 'check', 'Incident', 'minor', 'investigating', '2026-12-01T00:00:00Z')
    `)
    await query(`
      INSERT INTO "uptimeWindows" ("id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs")
      VALUES ('check', 'check', '1h', 100, 1, 1, 0)
    `)
    await query(
      `INSERT INTO "streaks" ("id", "user_id", "activity_kind") VALUES ('check', 'owner', 'visited')`,
    )
    await query(`
      INSERT INTO "subscribers" ("id", "address", "channel", "confirmToken", "unsubscribeToken")
      VALUES ('check', 'subscriber@example.test', 'email', 'confirm-token', 'unsubscribe-token')
    `)
    await query(`INSERT INTO "tasks" ("id", "owner_id", "title") VALUES ('check', 'owner', 'Task')`)
    await query(`
      INSERT INTO "resource-templates" ("id", "resourceType", "slug", "name", "snapshot")
      VALUES ('check', 'document', 'default', 'Template', '{}')
    `)
    await query(`
      INSERT INTO "versions" ("id", "resourceType", "resourceId", "version", "snapshot")
      VALUES ('check', 'document', 'versioned', 1, '{}')
    `)
    await query(
      `INSERT INTO "workspaces" ("id", "ownerId", "name", "slug") VALUES ('check', 'owner', 'Workspace', 'workspace')`,
    )
    await query(
      `INSERT INTO "workspace_members" ("workspaceId", "userId", "role") VALUES ('check', 'owner', 'owner')`,
    )
    await query(`
      INSERT INTO "workspace_invites" ("id", "workspaceId", "email", "role", "token", "expiresAt")
      VALUES ('check', 'check', 'invitee@example.test', 'member', 'invite', '2027-01-01T00:00:00Z')
    `)
  })

  it.each([
    ['meetings', 'status', 'invalid'],
    ['meetings', 'duration_seconds', -1],
    ['message_threads', 'unreadCountA', -1],
    ['message_threads', 'unreadCountB', -1],
    ['orders', 'status', 'invalid'],
    ['orders', 'subtotal', -1],
    ['orders', 'shipping', -1],
    ['orders', 'tax', -1],
    ['orders', 'discount', -1],
    ['order_items', 'price', -1],
    ['order_items', 'quantity', 0],
    ['order_items', 'position', -1],
    ['order_events', 'status', 'invalid'],
    ['payment_methods', 'expMonth', 13],
    ['payment_methods', 'expYear', 0],
    ['products', 'price', -1],
    ['products', 'inventory', -1],
    ['product_variants', 'price', -1],
    ['product_variants', 'inventory', -1],
    ['properties', 'latitude', -91],
    ['properties', 'longitude', 181],
    ['properties', 'unitCount', -1],
    ['property_units', 'bedrooms', -1],
    ['property_units', 'bathrooms', -1],
    ['property_units', 'maxOccupancy', -1],
    ['property_units', 'areaSquareMetres', -1],
    ['reviews', 'helpful', -1],
    ['room_types', 'capacity', 0],
    ['room_types', 'baseRateCents', -1],
    ['room_types', 'totalUnits', -1],
    ['resource-share-links', 'role', 'invalid'],
    ['resource-shares', 'role', 'invalid'],
    ['resource-shares', 'principalType', 'invalid'],
    ['checks', 'status', 'invalid'],
    ['checks', 'latencyMs', -1],
    ['incidents', 'severity', 'invalid'],
    ['incidents', 'status', 'invalid'],
    ['services', 'method', 'invalid'],
    ['uptimeWindows', 'window', 'invalid'],
    ['uptimeWindows', 'uptimePct', 101],
    ['uptimeWindows', 'totalChecks', -1],
    ['uptimeWindows', 'upChecks', 2],
    ['uptimeWindows', 'avgLatencyMs', -1],
    ['streaks', 'current_streak', -1],
    ['streaks', 'longest_streak', -1],
    ['streaks', 'freezes_used', -1],
    ['subscribers', 'channel', 'invalid'],
    ['subscribers', 'status', 'invalid'],
    ['tasks', 'priority', 5],
    ['resource-templates', 'version', 0],
    ['versions', 'version', 0],
    ['workspace_members', 'role', 'invalid'],
    ['workspace_invites', 'role', 'invalid'],
  ])('rejects invalid %s.%s = %s', async (table, column, value) => {
    const id = table === 'workspace_members' ? 'workspaceId' : 'id'
    await expect(
      query(`UPDATE "${table}" SET "${column}" = $1 WHERE "${id}" = 'check'`, [value]),
    ).rejects.toThrow(/CHECK constraint failed/)
  })

  it.each([
    ['payments', 'productId'],
    ['payments', 'platformKey'],
    ['projects', 'sandboxStatus'],
    ['users', 'twoFactorEnabled'],
    ['users', 'planAutoRenews'],
  ])('requires %s.%s', async (table, column) => {
    await expect(
      query(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = 'check'`),
    ).rejects.toThrow(/NOT NULL constraint failed/)
  })

  it('permits multiple accounts without a username or OAuth identity and enforces each populated identity', async () => {
    await query(`INSERT INTO "users" ("id") VALUES ('no-identity-1'), ('no-identity-2')`)
    await expect(
      query(`INSERT INTO "users" ("id", "username") VALUES ('duplicate-name', 'checked')`),
    ).rejects.toThrow(/UNIQUE constraint failed: users.username/)
    await query(`
      INSERT INTO "users" ("id", "oauthServer", "oauthId")
      VALUES ('oauth-google', 'google', 'provider-id'), ('oauth-github', 'github', 'provider-id')
    `)
    await expect(
      query(`
        INSERT INTO "users" ("id", "oauthServer", "oauthId")
        VALUES ('oauth-duplicate', 'google', 'provider-id')
      `),
    ).rejects.toThrow(/UNIQUE constraint failed: users.oauthServer, users.oauthId/)
  })

  it('only lets one credential row own each password reset token', async () => {
    await query(`
      INSERT INTO "usersSecrets" ("id", "passwordResetToken")
      VALUES ('password-reset-1', 'token-hash'), ('password-reset-2', NULL), ('password-reset-3', NULL)
    `)
    await expect(
      query(
        `UPDATE "usersSecrets" SET "passwordResetToken" = 'token-hash' WHERE "id" = 'password-reset-2'`,
      ),
    ).rejects.toThrow(/UNIQUE constraint failed: usersSecrets.passwordResetToken/)
  })

  it('indexes and cascades read markers within the correct thread', async () => {
    await query(`
      INSERT INTO "threads" ("id", "title", "creatorId")
      VALUES ('thread-a', 'Thread A', 'owner'), ('thread-b', 'Thread B', 'owner')
    `)
    await query(`
      INSERT INTO "thread_messages" ("id", "threadId", "userId", "body")
      VALUES ('message-a', 'thread-a', 'owner', 'Message')
    `)
    await expect(
      query(`
      INSERT INTO "thread_read_status" ("threadId", "userId", "lastReadMessageId")
      VALUES ('thread-b', 'owner', 'message-a')
    `),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    await query(`
      INSERT INTO "thread_read_status" ("threadId", "userId", "lastReadMessageId")
      VALUES ('thread-a', 'owner', 'message-a')
    `)
    await query(`DELETE FROM "threads" WHERE "id" = 'thread-a'`)
    expect((await query(`SELECT * FROM "thread_read_status"`)).rows).toEqual([])
  })

  it('restricts parent links to the same wiki space and cascades valid descendants', async () => {
    await query(`
      INSERT INTO "wiki_spaces" ("id", "owner_id", "name", "slug")
      VALUES ('wiki-a', 'owner-a', 'Space A', 'a'), ('wiki-b', 'owner-b', 'Space B', 'b')
    `)
    await query(`
      INSERT INTO "wiki_pages" ("id", "space_id", "slug", "title")
      VALUES ('page-a', 'wiki-a', 'a', 'Page A'), ('page-b', 'wiki-b', 'b', 'Page B')
    `)
    await expect(
      query(`UPDATE "wiki_pages" SET "parent_id" = 'page-a' WHERE "id" = 'page-b'`),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    await expect(
      query(`UPDATE "wiki_pages" SET "parent_id" = 'page-a' WHERE "id" = 'page-a'`),
    ).rejects.toThrow(/CHECK constraint failed/)
    await query(`
      INSERT INTO "wiki_pages" ("id", "space_id", "slug", "title", "parent_id")
      VALUES ('child-a', 'wiki-a', 'child', 'Child A', 'page-a')
    `)
    await query(`DELETE FROM "wiki_pages" WHERE "id" = 'page-a'`)
    expect((await query(`SELECT "id" FROM "wiki_pages"`)).rows).toEqual([{ id: 'page-b' }])
  })

  it('requires a workspace for both invites and memberships and cascades on hard delete', async () => {
    await expect(
      query(
        `INSERT INTO "workspace_members" ("workspaceId", "userId", "role") VALUES ('missing', 'user', 'member')`,
      ),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    await expect(
      query(`UPDATE "workspace_invites" SET "workspaceId" = 'missing' WHERE "id" = 'check'`),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    await query(`DELETE FROM "workspaces" WHERE "id" = 'check'`)
    expect((await query(`SELECT * FROM "workspace_members"`)).rows).toEqual([])
    expect((await query(`SELECT * FROM "workspace_invites"`)).rows).toEqual([])
  })
})

it('preserves a foreign-space wiki page on legacy schemas and rolls back if the delete fails', async () => {
  const legacy = createPool({ path: join(dir, 'legacy-wiki.db') })
  setPool(legacy)
  setStore(createStore(legacy))
  try {
    // The old schema used a foreign key on parent_id alone, permitting edges
    // between spaces and cascading deletes through those invalid edges.
    for (const statement of [
      'CREATE TABLE wiki_spaces (id UUID PRIMARY KEY NOT NULL)',
      `CREATE TABLE wiki_pages (
        id UUID PRIMARY KEY NOT NULL,
        space_id UUID NOT NULL REFERENCES wiki_spaces(id),
        parent_id UUID REFERENCES wiki_pages(id) ON DELETE CASCADE
      )`,
      'CREATE TABLE delete_guard (page_id UUID REFERENCES wiki_pages(id))',
      "INSERT INTO wiki_spaces VALUES ('space-a'), ('space-b')",
      "INSERT INTO wiki_pages VALUES ('page-a', 'space-a', NULL), ('page-b', 'space-b', 'page-a')",
      "INSERT INTO delete_guard VALUES ('page-a')",
    ])
      await legacy.query(statement)

    await expect(deletePage('page-a')).rejects.toThrow(/FOREIGN KEY constraint failed/)
    expect(
      (await legacy.query("SELECT parent_id FROM wiki_pages WHERE id = 'page-b'")).rows,
    ).toEqual([{ parent_id: 'page-a' }])

    await legacy.query('DELETE FROM delete_guard')
    await expect(deletePage('page-a')).resolves.toBe(true)
    expect((await legacy.query('SELECT id, parent_id FROM wiki_pages')).rows).toEqual([
      { id: 'page-b', parent_id: null },
    ])
  } finally {
    await legacy.end()
  }
})
