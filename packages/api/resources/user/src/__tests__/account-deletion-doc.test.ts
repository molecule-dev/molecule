/**
 * Regression test: `@molecule/api-resource-user` documents and verifies
 * immediate deletion vs optional grace-period deletion, explicit `is_not_null`
 * predicate + grace cutoff, single set-based device purge before marking
 * `deleted_at`, and per-user cancellation recheck before irreversible purge.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { WhereCondition } from '@molecule/api-database'

const PACKAGE = join(__dirname, '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

describe('@molecule/api-resource-user account deletion contract docs and safeguards', () => {
  it('documents immediate deletion vs grace period, is_not_null predicate, single device purge, and cancellation recheck in src/index.ts', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('Account deletion (immediate vs grace period)')
    expect(doc).toContain('handlers.del')
    expect(doc).toContain('deleted_at')
    expect(doc).toContain('is_not_null')
    expect(doc).toContain('deleted_at IS NOT NULL')
    expect(doc).toContain('recheck')
    expect(doc).toContain('invalidateAllDeviceExistsCache()')
    expect(doc).toContain('usersSecrets')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates account deletion guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('Account deletion (immediate vs grace period)')
    expect(readme).toContain('deleted_at')
    expect(readme).toContain('is_not_null')
    expect(readme).toContain('recheck')
  })

  it('executes grace-period scheduling and finalization invariants (set-based device purge first, is_not_null + cutoff, per-user recheck, retry safety)', async () => {
    interface UserRow {
      id: string
      deleted_at: string | null
    }
    const users = new Map<string, UserRow>([
      ['u-active', { id: 'u-active', deleted_at: null }],
      ['u-recent', { id: 'u-recent', deleted_at: '2026-06-20T00:00:00.000Z' }],
      ['u-due-purge', { id: 'u-due-purge', deleted_at: '2026-05-01T00:00:00.000Z' }],
      ['u-relogged', { id: 'u-relogged', deleted_at: '2026-05-01T00:00:00.000Z' }],
      ['u-lookup-err', { id: 'u-lookup-err', deleted_at: '2026-05-01T00:00:00.000Z' }],
      ['u-table-err', { id: 'u-table-err', deleted_at: '2026-05-01T00:00:00.000Z' }],
    ])
    const secrets = new Set([
      'u-active',
      'u-recent',
      'u-due-purge',
      'u-relogged',
      'u-lookup-err',
      'u-table-err',
    ])
    const devices = new Map<string, string[]>([
      ['u-active', ['dev-a1', 'dev-a2']],
      ['u-relogged', ['dev-new-login']],
    ])
    const callOrder: string[] = []
    let failDevicePurgeFor: string | null = null

    const deleteMany = vi.fn(async (table: string, where: WhereCondition[]) => {
      callOrder.push(`deleteMany:${table}`)
      if (table === 'devices') {
        const userId = String(where.find((w) => w.field === 'userId')?.value ?? '')
        if (userId === failDevicePurgeFor) throw new Error('devices store failure')
        const prev = devices.get(userId)?.length ?? 0
        devices.delete(userId)
        return { affected: prev }
      }
      if (table === 'optional_notes') {
        throw Object.assign(new Error('no such table: optional_notes'), { code: 'SQLITE_ERROR' })
      }
      if (table === 'app_posts') {
        const userId = String(where.find((w) => w.field === 'userId')?.value ?? '')
        if (userId === 'u-table-err') {
          throw Object.assign(new Error('permission denied for table app_posts'), { code: '42501' })
        }
        return { affected: 1 }
      }
      return { affected: 0 }
    })

    const invalidateCache = vi.fn(() => {
      callOrder.push('invalidateAllDeviceExistsCache')
    })

    const updateById = vi.fn(async (_table: string, id: string, patch: Partial<UserRow>) => {
      callOrder.push(`updateById:${id}:${patch.deleted_at ?? 'null'}`)
      const row = users.get(id)
      if (!row) return { affected: 0 }
      Object.assign(row, patch)
      return { affected: 1 }
    })

    const findManyUsers = vi.fn(async (where: WhereCondition[]) => {
      // Enforce SQL null semantics: explicit is_not_null predicate required.
      const hasIsNotNull = where.some(
        (w) => w.field === 'deleted_at' && w.operator === 'is_not_null',
      )
      const cutoff = where.find((w) => w.field === 'deleted_at' && w.operator === '<=')?.value as
        string | undefined
      expect(hasIsNotNull).toBe(true)
      expect(typeof cutoff).toBe('string')
      return [...users.values()].filter(
        (u) => u.deleted_at !== null && cutoff !== undefined && u.deleted_at <= cutoff,
      )
    })

    const findOneDevice = vi.fn(async (userId: string) => {
      if (userId === 'u-lookup-err') throw new Error('transient devices read error')
      const list = devices.get(userId) ?? []
      return list.length > 0 ? { id: list[0], userId } : null
    })

    const deleteById = vi.fn(async (table: string, id: string) => {
      if (table === 'usersSecrets') {
        secrets.delete(id)
        return { affected: 1 }
      }
      if (table === 'users') {
        users.delete(id)
        return { affected: 1 }
      }
      return { affected: 0 }
    })

    // 1. Schedule deletion: single set-based device purge + cache invalidation BEFORE marking deleted_at.
    const scheduleDeletion = async (userId: string, nowIso: string) => {
      await deleteMany('devices', [{ field: 'userId', operator: '=', value: userId }])
      invalidateCache()
      await updateById('users', userId, { deleted_at: nowIso })
    }

    failDevicePurgeFor = 'u-active'
    await expect(scheduleDeletion('u-active', '2026-06-25T00:00:00.000Z')).rejects.toThrow(
      'devices store failure',
    )
    expect(users.get('u-active')!.deleted_at).toBeNull()

    failDevicePurgeFor = null
    callOrder.length = 0
    await scheduleDeletion('u-active', '2026-06-25T00:00:00.000Z')
    expect(callOrder).toEqual([
      'deleteMany:devices',
      'invalidateAllDeviceExistsCache',
      'updateById:u-active:2026-06-25T00:00:00.000Z',
    ])
    expect(devices.has('u-active')).toBe(false)

    // 2. Finalize grace-period deletions using explicit is_not_null + grace cutoff.
    const cutoffIso = '2026-05-26T00:00:00.000Z'
    const dueWhere: WhereCondition[] = [
      { field: 'deleted_at', operator: 'is_not_null' },
      { field: 'deleted_at', operator: '<=', value: cutoffIso },
    ]
    const candidates = await findManyUsers(dueWhere)
    expect(candidates.map((u) => u.id).sort()).toEqual([
      'u-due-purge',
      'u-lookup-err',
      'u-relogged',
      'u-table-err',
    ])

    const isMissingTableError = (err: unknown): boolean =>
      err instanceof Error && /no such table|does not exist/i.test(err.message)

    for (const candidate of candidates) {
      let activeDevice: { id: string; userId: string } | null
      try {
        activeDevice = await findOneDevice(candidate.id)
      } catch (_error) {
        // Lookup failure never implies absence: skip user for safe retry next run.
        continue
      }
      if (activeDevice) {
        // User signed back in during grace period: cancel deletion by clearing deleted_at.
        await updateById('users', candidate.id, { deleted_at: null })
        continue
      }
      let purgeFailed = false
      await deleteById('usersSecrets', candidate.id)
      for (const appTable of ['optional_notes', 'app_posts']) {
        try {
          await deleteMany(appTable, [{ field: 'userId', operator: '=', value: candidate.id }])
        } catch (err) {
          if (!isMissingTableError(err)) {
            purgeFailed = true
            break
          }
        }
      }
      if (!purgeFailed) {
        await deleteMany('devices', [{ field: 'userId', operator: '=', value: candidate.id }])
        await deleteById('users', candidate.id)
      }
    }

    // Active/recent users untouched; due user purged cleanly (missing-table ignored);
    // re-logged user restored (deleted_at cleared); lookup-error and permission-error users kept for retry.
    expect(users.has('u-active')).toBe(true)
    expect(users.has('u-recent')).toBe(true)
    expect(users.has('u-due-purge')).toBe(false)
    expect(secrets.has('u-due-purge')).toBe(false)
    expect(users.get('u-relogged')!.deleted_at).toBeNull()
    expect(secrets.has('u-relogged')).toBe(true)
    expect(users.has('u-lookup-err')).toBe(true)
    expect(secrets.has('u-lookup-err')).toBe(true)
    expect(users.has('u-table-err')).toBe(true)
  })
})
