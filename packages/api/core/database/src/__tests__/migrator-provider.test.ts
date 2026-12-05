import { beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import { getMigrator, hasMigrator, runMigrations, setMigrator } from '../migrator-provider.js'

describe('database migrator bond', () => {
  beforeEach(() => {
    unbond('database-migrator')
  })

  it('reports unbonded and throws a clear error before setMigrator', async () => {
    expect(hasMigrator()).toBe(false)
    expect(() => getMigrator()).toThrow('Database migrator not configured')
    await expect(runMigrations('/tmp/migrations')).rejects.toThrow(
      'Database migrator not configured',
    )
  })

  it('delegates runMigrations with dir and options to the bonded factory', async () => {
    const runner = vi.fn(async () => {})
    const factory = vi.fn(() => runner)
    setMigrator(factory)

    expect(hasMigrator()).toBe(true)
    expect(getMigrator()).toBe(factory)

    await runMigrations('/app/migrations', { namespace: '__setup__' })
    expect(factory).toHaveBeenCalledWith('/app/migrations', { namespace: '__setup__' })
    expect(runner).toHaveBeenCalledOnce()
  })
})
