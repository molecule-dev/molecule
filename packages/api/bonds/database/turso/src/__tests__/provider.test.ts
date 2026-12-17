/**
 * The package's exported surface: the typed provider, the default pool/store
 * (created without reading or sending anything), the factories, and the
 * self-registered secret definitions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DatabaseProvider, DataStore } from '@molecule/api-database'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import { createDatabasePool, createProvider, pool, provider, store } from '../provider.js'
import { databaseTursoSecretDefinitions } from '../secrets.js'
import { createHranaServer, type HranaServer } from './hrana-server.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<typeof fetch>()
const ENV_KEYS = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TURSO_BASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}
let server: HranaServer

const DATA_STORE_METHODS: Array<keyof DataStore> = [
  'findById',
  'findOne',
  'findMany',
  'count',
  'create',
  'updateById',
  'updateMany',
  'deleteById',
  'deleteMany',
]

beforeEach(() => {
  vi.resetAllMocks()
  server = createHranaServer({ token: 'tok' })
  mockFetch.mockImplementation(server.handle)
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  server.close()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('provider', () => {
  it('is a typed DatabaseProvider whose pool is the default pool', () => {
    const typed: DatabaseProvider = provider
    expect(typed.pool).toBe(pool)
    expect(typeof typed.createPool).toBe('function')
    expect(typeof pool.query).toBe('function')
    expect(typeof pool.connect).toBe('function')
    expect(typeof pool.transaction).toBe('function')
    expect(typeof pool.end).toBe('function')
  })

  it('builds a pool from the generic DatabaseConfig (connectionString, password, timeout)', async () => {
    const configured = provider.createPool!({
      connectionString: 'libsql://cfg-org.turso.io',
      password: 'tok',
      connectionTimeoutMillis: 1_234,
    })
    await configured.query('SELECT 1')
    expect(server.requests[0].url).toBe('https://cfg-org.turso.io/v2/pipeline')
    expect(server.requests[0].headers.authorization).toBe('Bearer tok')
  })

  it('created the default pool without reading the environment or sending anything', async () => {
    expect(mockFetch).not.toHaveBeenCalled()
    await expect(pool.query('SELECT 1')).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    process.env.TURSO_DATABASE_URL = 'libsql://late-org.turso.io'
    process.env.TURSO_AUTH_TOKEN = 'tok'
    expect((await pool.query<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }])
    expect(server.requests[0].url).toBe('https://late-org.turso.io/v2/pipeline')
  })

  it('exposes a default store with every DataStore method', () => {
    for (const method of DATA_STORE_METHODS) expect(typeof store[method]).toBe('function')
  })

  it('creates configured stores and pools', async () => {
    const configuredStore = createProvider({ url: 'http://127.0.0.1:8080', authToken: 'tok' })
    for (const method of DATA_STORE_METHODS) expect(typeof configuredStore[method]).toBe('function')
    await configuredStore.count('sqlite_master')
    expect(server.requests[0].url).toBe('http://127.0.0.1:8080/v2/pipeline')

    const rawPool = createDatabasePool({ url: 'libsql://raw-org.turso.io', authToken: 'tok' })
    await rawPool.query('SELECT 1')
    expect(server.requests[1].url).toBe('https://raw-org.turso.io/v2/pipeline')
  })
})

describe('secrets', () => {
  it('registers both definitions with a label, instructions, help URL and example', () => {
    expect(databaseTursoSecretDefinitions.map((definition) => definition.key)).toEqual([
      'TURSO_DATABASE_URL',
      'TURSO_AUTH_TOKEN',
    ])
    for (const definition of databaseTursoSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
      expect(definition.description).toMatch(/^Turso [A-Za-z ]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/docs\.turso\.tech\//)
      expect(definition.required).toBe(true)
      expect(definition.example).toBeTruthy()
    }
  })
})

describe('package barrel', () => {
  it('exports the public surface', () => {
    for (const name of [
      'createPool',
      'createStore',
      'createProvider',
      'createDatabasePool',
      'pool',
      'store',
      'provider',
      'sqlCapabilities',
      'databaseTursoSecretDefinitions',
      'TURSO_PIPELINE_PATH',
      'TURSO_DEFAULT_TIMEOUT_MS',
      'toHttpUrl',
      'resolveEndpoint',
      'executePipeline',
      'encodeValue',
      'decodeValue',
      'toQueryResult',
      'toSqliteErrorCode',
      'TursoApiError',
      'TursoNetworkError',
      'TursoProtocolError',
      'TursoSqlError',
    ]) {
      expect(barrel, name).toHaveProperty(name)
    }
  })
})
