/**
 * Tests for the 1Password Connect secrets provider, against an in-memory
 * fake of the Connect REST API behind a stubbed global `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  OnePasswordApiError,
  OnePasswordLookupError,
  OnePasswordNetworkError,
  OnePasswordResponseError,
} from '../errors.js'
import { createOnePasswordProvider, provider as defaultProvider } from '../provider.js'

const { trackBondFailure, logger } = vi.hoisted(() => ({
  trackBondFailure: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))
vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => logger,
}))

const TOKEN = 'op-token-123'
const BASE = 'http://op.test:8080/v1'
const ENV_KEYS = [
  'OP_CONNECT_HOST',
  'OP_CONNECT_BASE_URL',
  'OP_CONNECT_TOKEN',
  'OP_CONNECT_VAULT',
  'STRIPE_SECRET_KEY',
  'API_TOKEN',
  'MISSING_KEY',
]
const savedEnv: Record<string, string | undefined> = {}
const mockFetch = vi.fn()

type Json = Record<string, unknown>
type Override = (method: string, path: string) => Response | Promise<Response> | undefined

/** The fake Connect server's data and optional per-request override. */
let state: { base: string; vaults: Json[]; items: Record<string, Json>; override?: Override }
let created = 0

const field = (id: string, value: string | undefined, extra: Json = {}): Json => ({
  id,
  label: id,
  ...(value === undefined ? {} : { value }),
  ...extra,
})

/** Fresh vault contents for each test. */
function seed(): void {
  state = {
    base: BASE,
    vaults: [
      { id: 'vlt1', name: 'Production' },
      { id: 'vlt2', name: 'Staging' },
    ],
    items: {
      itm1: {
        id: 'itm1',
        title: 'STRIPE_SECRET_KEY',
        category: 'PASSWORD',
        fields: [
          field('password', 'sk_live_123', { type: 'CONCEALED', purpose: 'PASSWORD' }),
          field('notesPlain', 'rotate yearly', { purpose: 'NOTES' }),
        ],
      },
      itm2: {
        id: 'itm2',
        title: 'API_TOKEN',
        category: 'API_CREDENTIAL',
        fields: [field('username', 'svc'), field('credential', 'cred-xyz', { type: 'CONCEALED' })],
      },
      itm3: {
        id: 'itm3',
        title: 'NOTE_SECRET',
        category: 'SECURE_NOTE',
        fields: [field('notesPlain', 'note-secret', { purpose: 'NOTES' })],
      },
      itm4: {
        id: 'itm4',
        title: 'Primary database',
        category: 'DATABASE',
        fields: [
          { id: 'hostname', label: 'server', value: 'db.internal' },
          { id: 'port', label: 'port', value: '5432' },
          { id: 'user', label: '', value: 'app' },
          { id: 'dup', label: 'port', value: '6543' },
          { id: 'sid', label: 'sid' },
        ],
      },
      itm5: {
        id: 'itm5',
        title: 'OLD_KEY',
        category: 'PASSWORD',
        state: 'ARCHIVED',
        fields: [field('password', 'old', { purpose: 'PASSWORD' })],
      },
    },
  }
}

/** Applies a Connect JSON Patch document to a stored item. */
function applyPatch(item: Json, ops: { op: string; path: string; value: unknown }[]): void {
  const fields = item.fields as Json[]
  for (const { op, path, value } of ops) {
    const fieldValue = path.match(/^\/fields\/([^/]+)\/value$/)
    if (fieldValue && (op === 'replace' || op === 'add')) {
      const id = fieldValue[1].replace(/~1/g, '/').replace(/~0/g, '~')
      const target = fields.find((entry) => entry.id === id)
      if (!target) throw new Error(`no field ${id}`)
      target.value = value
    } else if (path === '/fields' && op === 'add') {
      fields.push({ id: `gen${fields.length}`, ...(value as Json) })
    } else {
      throw new Error(`unsupported patch ${op} ${path}`)
    }
  }
}

/** Routes each stubbed `fetch` call to the fake Connect API. */
function fakeConnect(): void {
  mockFetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    const path = url.startsWith(state.base) ? url.slice(state.base.length) : url
    const override = await state.override?.(method, path)
    if (override) return override
    if (method === 'GET' && path === '/vaults') return Response.json(state.vaults)
    if (path === '/vaults/vlt1/items') {
      if (method === 'GET') {
        return Response.json(
          Object.values(state.items).map(({ fields: _fields, ...summary }) => summary),
        )
      }
      if (method === 'POST') {
        const id = `new${++created}`
        state.items[id] = { id, ...(JSON.parse(String(init.body)) as Json) }
        return Response.json(state.items[id])
      }
    }
    const itemPath = path.match(/^\/vaults\/vlt1\/items\/([^/]+)$/)
    const item = itemPath ? state.items[itemPath[1]] : undefined
    if (itemPath && item) {
      if (method === 'GET') return Response.json(item)
      if (method === 'DELETE') {
        delete state.items[itemPath[1]]
        return new Response(null, { status: 204 })
      }
      if (method === 'PATCH') {
        applyPatch(item, JSON.parse(String(init.body)))
        return Response.json(item)
      }
    }
    return Response.json({ status: 404, message: 'Not found' }, { status: 404 })
  })
}

/** `METHOD /path` of every request sent so far. */
const requests = (): string[] =>
  mockFetch.mock.calls.map(
    ([url, init]: [string, RequestInit]) =>
      `${init.method ?? 'GET'} ${url.slice(state.base.length)}`,
  )

/** The JSON body sent with the request at `index`. */
const sentBody = (index: number): unknown =>
  JSON.parse(String((mockFetch.mock.calls[index][1] as RequestInit).body))

/** Captures the rejection of a promise. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.OP_CONNECT_HOST = 'http://op.test:8080'
  process.env.OP_CONNECT_TOKEN = TOKEN
  process.env.OP_CONNECT_VAULT = 'Production'
  seed()
  fakeConnect()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('provider shape', () => {
  it('implements every SecretsProvider method plus list and getFields', () => {
    for (const instance of [createOnePasswordProvider(), defaultProvider]) {
      expect(instance.name).toBe('1password')
      for (const method of [
        'get',
        'getMany',
        'set',
        'delete',
        'isAvailable',
        'syncToEnv',
        'list',
        'getFields',
      ] as const) {
        expect(typeof instance[method]).toBe('function')
      }
    }
  })

  it('reads the environment lazily, so the import-time default provider works once env is set', async () => {
    delete process.env.OP_CONNECT_HOST
    delete process.env.OP_CONNECT_TOKEN
    delete process.env.OP_CONNECT_VAULT
    await expect(defaultProvider.isAvailable()).resolves.toBe(false)
    process.env.OP_CONNECT_HOST = 'http://op.test:8080'
    process.env.OP_CONNECT_TOKEN = TOKEN
    process.env.OP_CONNECT_VAULT = 'Production'
    await expect(defaultProvider.get('NOTE_SECRET')).resolves.toBe('note-secret')
  })
})

describe('get', () => {
  it('resolves the vault, lists items and reads the item titled with the key', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBe('sk_live_123')

    expect(requests()).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'GET /vaults/vlt1/items/itm1',
    ])
    for (const [url, init] of mockFetch.mock.calls as [string, RequestInit][]) {
      expect(url.startsWith(`${BASE}/`)).toBe(true)
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(init.headers).toEqual({
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/json',
      })
      expect(init.body).toBeUndefined()
    }
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('returns undefined without fetching an item when no item has the title', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.get('MISSING_KEY')).resolves.toBeUndefined()
    await expect(provider.get('constructor')).resolves.toBeUndefined()
    await expect(provider.get('OLD_KEY')).resolves.toBeUndefined()
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults/vlt1/items'])
  })

  it('maps the credential field of API Credential items and the only filled field otherwise', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.get('API_TOKEN')).resolves.toBe('cred-xyz')
    await expect(provider.get('NOTE_SECRET')).resolves.toBe('note-secret')
  })

  it('returns undefined for items whose value field is empty or that have no fields', async () => {
    state.items.e1 = {
      id: 'e1',
      title: 'EMPTY_PASSWORD',
      fields: [field('password', undefined, { purpose: 'PASSWORD' })],
    }
    state.items.e2 = { id: 'e2', title: 'NO_FIELDS' }
    state.items.e3 = {
      id: 'e3',
      title: 'ALL_EMPTY',
      fields: [field('a', undefined), field('b', '')],
    }
    const provider = createOnePasswordProvider()
    expect(await provider.getMany(['EMPTY_PASSWORD', 'NO_FIELDS', 'ALL_EMPTY'])).toEqual({
      EMPTY_PASSWORD: undefined,
      NO_FIELDS: undefined,
      ALL_EMPTY: undefined,
    })
  })

  it('throws OnePasswordLookupError for an item with several filled fields and no value field', async () => {
    const provider = createOnePasswordProvider()
    const error = await rejectionOf(provider.get('Primary database'))
    expect(error).toBeInstanceOf(OnePasswordLookupError)
    expect(error.message).toContain('"Primary database" has several fields')
    expect(error.message).not.toMatch(/db\.internal|5432/)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'secrets-1password',
      operation: 'get',
      error,
    })
  })

  it('refuses to pick between items that share a title', async () => {
    state.items.copy = {
      ...state.items.itm1,
      id: 'copy',
      fields: [field('password', 'other', { purpose: 'PASSWORD' })],
    }
    const provider = createOnePasswordProvider()
    const error = await rejectionOf(provider.get('STRIPE_SECRET_KEY'))
    expect(error).toBeInstanceOf(OnePasswordLookupError)
    expect(error.message).toBe(
      '2 items in the 1Password vault are titled "STRIPE_SECRET_KEY". Delete or rename the duplicates so the secret has one value.',
    )
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults/vlt1/items'])
  })

  it('accepts a vault ID as OP_CONNECT_VAULT', async () => {
    process.env.OP_CONNECT_VAULT = 'vlt1'
    await expect(createOnePasswordProvider().get('API_TOKEN')).resolves.toBe('cred-xyz')
  })

  it('reports a vault that is missing or whose title is ambiguous', async () => {
    process.env.OP_CONNECT_VAULT = 'Nope'
    const missing = await rejectionOf(createOnePasswordProvider().get('API_TOKEN'))
    expect(missing).toBeInstanceOf(OnePasswordLookupError)
    expect(missing.message).toMatch(/^No 1Password vault with the ID or title "Nope"/)
    expect(missing.message).not.toContain(TOKEN)

    state.vaults.push({ id: 'vlt3', name: 'Staging' })
    process.env.OP_CONNECT_VAULT = 'Staging'
    const ambiguous = await rejectionOf(createOnePasswordProvider().get('API_TOKEN'))
    expect(ambiguous.message).toBe(
      '2 1Password vaults are titled "Staging". Set OP_CONNECT_VAULT to the vault ID instead.',
    )
  })

  it('honors OP_CONNECT_BASE_URL and explicit options', async () => {
    process.env.OP_CONNECT_BASE_URL = 'https://proxy.example.com/op-api/'
    state.base = 'https://proxy.example.com/op-api'
    await expect(createOnePasswordProvider().get('API_TOKEN')).resolves.toBe('cred-xyz')
    expect(mockFetch.mock.calls[0][0]).toBe('https://proxy.example.com/op-api/vaults')

    for (const key of [
      'OP_CONNECT_BASE_URL',
      'OP_CONNECT_HOST',
      'OP_CONNECT_TOKEN',
      'OP_CONNECT_VAULT',
    ]) {
      delete process.env[key]
    }
    mockFetch.mockClear()
    state.base = 'http://explicit:9000/v1'
    const provider = createOnePasswordProvider({
      host: 'http://explicit:9000',
      token: 'explicit-token',
      vault: 'vlt1',
    })
    await expect(provider.get('API_TOKEN')).resolves.toBe('cred-xyz')
    expect(mockFetch.mock.calls[0][0]).toBe('http://explicit:9000/v1/vaults')
    expect((mockFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer explicit-token',
    })
  })

  it('throws configNotConfiguredError, without any request, for each missing setting', async () => {
    for (const key of ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN', 'OP_CONNECT_VAULT']) {
      const saved = process.env[key]
      delete process.env[key]
      trackBondFailure.mockClear()
      const error = await rejectionOf(createOnePasswordProvider().get('API_TOKEN'))
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(error.message).toContain(`${key} is not set — 1Password secrets is disabled.`)
      const [event] = trackBondFailure.mock.calls[0]
      expect(event).toMatchObject({ bond: 'secrets-1password', operation: 'get' })
      expect(event.error.name).toBe('OnePasswordNotConfigured')
      expect(event.error.message).toContain(key)
      process.env[key] = saved
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getMany', () => {
  it('lists once, fetches each matched item once and returns a null-prototype record', async () => {
    state.items.proto = {
      id: 'proto',
      title: '__proto__',
      fields: [field('password', 'proto-value', { purpose: 'PASSWORD' })],
    }
    const provider = createOnePasswordProvider()
    const values = await provider.getMany([
      'STRIPE_SECRET_KEY',
      'API_TOKEN',
      'MISSING_KEY',
      'STRIPE_SECRET_KEY',
      '__proto__',
      'toString',
    ])
    expect(Object.getPrototypeOf(values)).toBeNull()
    expect({ ...values }).toEqual({
      STRIPE_SECRET_KEY: 'sk_live_123',
      API_TOKEN: 'cred-xyz',
      MISSING_KEY: undefined,
      ['__proto__']: 'proto-value',
      toString: undefined,
    })
    expect(Object.hasOwn(values, '__proto__')).toBe(true)
    expect(requests()).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'GET /vaults/vlt1/items/itm1',
      'GET /vaults/vlt1/items/itm2',
      'GET /vaults/vlt1/items/proto',
    ])
  })

  it('fails as a whole when one key is ambiguous', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.getMany(['API_TOKEN', 'Primary database'])).rejects.toBeInstanceOf(
      OnePasswordLookupError,
    )
    expect(trackBondFailure).toHaveBeenCalledOnce()
    expect(trackBondFailure.mock.calls[0][0].operation).toBe('getMany')
  })
})

describe('cache', () => {
  it('serves item lists and values from the cache until the TTL passes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T00:00:00Z'))
    const provider = createOnePasswordProvider()
    await provider.get('STRIPE_SECRET_KEY')
    await provider.get('STRIPE_SECRET_KEY')
    await provider.getMany(['STRIPE_SECRET_KEY'])
    expect(requests()).toHaveLength(3)

    vi.setSystemTime(new Date('2026-12-17T00:00:59Z'))
    await provider.get('STRIPE_SECRET_KEY')
    expect(requests()).toHaveLength(3)

    vi.setSystemTime(new Date('2026-12-17T00:01:01Z'))
    await provider.get('STRIPE_SECRET_KEY')
    expect(requests()).toHaveLength(6)
  })

  it('honors a custom cacheTtl, and cacheTtl 0 always asks Connect', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T00:00:00Z'))
    const short = createOnePasswordProvider({ cacheTtl: 1_000 })
    await short.get('API_TOKEN')
    vi.setSystemTime(new Date('2026-12-17T00:00:02Z'))
    await short.get('API_TOKEN')
    expect(requests()).toHaveLength(6)

    mockFetch.mockClear()
    const uncached = createOnePasswordProvider({ cacheTtl: 0 })
    await uncached.get('API_TOKEN')
    await uncached.get('API_TOKEN')
    expect(requests()).toHaveLength(6)
  })

  it('drops cached data when the connection settings change', async () => {
    const provider = createOnePasswordProvider()
    await provider.get('API_TOKEN')
    process.env.OP_CONNECT_TOKEN = 'rotated-token'
    await provider.get('API_TOKEN')
    expect(requests()).toHaveLength(6)
    expect((mockFetch.mock.calls[5][1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer rotated-token',
    })
  })

  it('retries with fresh data when a cached item has since been deleted', async () => {
    const provider = createOnePasswordProvider()
    await provider.get('API_TOKEN')
    delete state.items.itm1
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBeUndefined()
    expect(requests().slice(3)).toEqual([
      'GET /vaults/vlt1/items/itm1',
      'GET /vaults',
      'GET /vaults/vlt1/items',
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('clears the cache when Connect rejects the token', async () => {
    const provider = createOnePasswordProvider()
    await provider.get('API_TOKEN')
    state.override = () => Response.json({ status: 401, message: 'Invalid token' }, { status: 401 })
    await expect(provider.isAvailable()).resolves.toBe(false)
    state.override = undefined
    mockFetch.mockClear()
    await provider.get('API_TOKEN')
    expect(requests()).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'GET /vaults/vlt1/items/itm2',
    ])
  })

  it('never caches a read that started before a write', async () => {
    const provider = createOnePasswordProvider()
    let release!: () => void
    let started!: () => void
    const readStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const oldItem = JSON.parse(JSON.stringify(state.items.itm1)) as Json
    state.override = (method, path) => {
      if (method !== 'GET' || path !== '/vaults/vlt1/items/itm1') return undefined
      state.override = undefined
      started()
      return new Promise<Response>((resolve) => {
        release = () => resolve(Response.json(oldItem))
      })
    }
    const pending = provider.get('STRIPE_SECRET_KEY')
    await readStarted
    await provider.set('STRIPE_SECRET_KEY', 'sk_new')
    release()
    await expect(pending).resolves.toBe('sk_live_123')
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBe('sk_new')
  })
})

describe('set', () => {
  it('creates a Password item when none has the title', async () => {
    const provider = createOnePasswordProvider()
    await provider.set('NEW_KEY', 'new-value')
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults/vlt1/items', 'POST /vaults/vlt1/items'])
    const init = mockFetch.mock.calls[2][1] as RequestInit
    expect(init.redirect).toBe('error')
    expect(init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    })
    expect(sentBody(2)).toEqual({
      vault: { id: 'vlt1' },
      title: 'NEW_KEY',
      category: 'PASSWORD',
      fields: [
        {
          id: 'password',
          type: 'CONCEALED',
          purpose: 'PASSWORD',
          label: 'password',
          value: 'new-value',
        },
      ],
    })
    await expect(provider.get('NEW_KEY')).resolves.toBe('new-value')
  })

  it('replaces the value field of an existing item and invalidates the cache', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBe('sk_live_123')
    await provider.set('STRIPE_SECRET_KEY', 'sk_new')
    await provider.set('API_TOKEN', 'cred-new')
    expect(requests().slice(3, 7)).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'GET /vaults/vlt1/items/itm1',
      'PATCH /vaults/vlt1/items/itm1',
    ])
    expect(sentBody(6)).toEqual([
      { op: 'replace', path: '/fields/password/value', value: 'sk_new' },
    ])
    expect(sentBody(10)).toEqual([
      { op: 'replace', path: '/fields/credential/value', value: 'cred-new' },
    ])
    await expect(provider.getMany(['STRIPE_SECRET_KEY', 'API_TOKEN'])).resolves.toEqual({
      STRIPE_SECRET_KEY: 'sk_new',
      API_TOKEN: 'cred-new',
    })
  })

  it('adds a value to an empty value field, and a password field to an item without fields', async () => {
    state.items.e1 = {
      id: 'e1',
      title: 'EMPTY_PASSWORD',
      fields: [field('password', undefined, { purpose: 'PASSWORD' })],
    }
    state.items.e2 = { id: 'e2', title: 'NO_FIELDS', fields: [] }
    const provider = createOnePasswordProvider()
    await provider.set('EMPTY_PASSWORD', 'filled')
    expect(sentBody(3)).toEqual([{ op: 'add', path: '/fields/password/value', value: 'filled' }])
    await provider.set('NO_FIELDS', 'fresh')
    expect(sentBody(7)).toEqual([
      {
        op: 'add',
        path: '/fields',
        value: { type: 'CONCEALED', label: 'password', value: 'fresh' },
      },
    ])
    await expect(provider.getMany(['EMPTY_PASSWORD', 'NO_FIELDS'])).resolves.toEqual({
      EMPTY_PASSWORD: 'filled',
      NO_FIELDS: 'fresh',
    })
  })

  it('escapes field IDs as JSON Pointer segments', async () => {
    state.items.odd = {
      id: 'odd',
      title: 'ODD',
      fields: [{ id: 'a/b~c', label: 'credential', value: 'x' }],
    }
    await createOnePasswordProvider().set('ODD', 'y')
    expect(sentBody(3)).toEqual([{ op: 'replace', path: '/fields/a~1b~0c/value', value: 'y' }])
  })

  it('refuses to guess the field of an ambiguous item', async () => {
    state.items.blank = {
      id: 'blank',
      title: 'BLANK',
      fields: [field('a', undefined), field('b', undefined)],
    }
    const provider = createOnePasswordProvider()
    await expect(provider.set('Primary database', 'v')).rejects.toBeInstanceOf(
      OnePasswordLookupError,
    )
    await expect(provider.set('BLANK', 'v')).rejects.toBeInstanceOf(OnePasswordLookupError)
    expect(requests().filter((request) => request.startsWith('PATCH'))).toEqual([])
    expect(trackBondFailure.mock.calls.map(([event]) => event.operation)).toEqual(['set', 'set'])
  })

  it('looks the item up fresh, so a warm cache never creates a duplicate', async () => {
    const provider = createOnePasswordProvider()
    await provider.get('API_TOKEN')
    state.items.late = {
      id: 'late',
      title: 'LATE_KEY',
      fields: [field('password', 'v1', { purpose: 'PASSWORD' })],
    }
    await provider.set('LATE_KEY', 'v2')
    expect(requests().slice(3)).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'GET /vaults/vlt1/items/late',
      'PATCH /vaults/vlt1/items/late',
    ])
  })

  it('keeps the written value and the token out of errors and telemetry', async () => {
    state.override = (method) =>
      method === 'POST'
        ? Response.json(
            { status: 400, message: `Validation failed for "hunter2-value" (${TOKEN})` },
            { status: 400 },
          )
        : undefined
    const provider = createOnePasswordProvider()
    const error = await rejectionOf(provider.set('NEW_KEY', 'hunter2-value'))
    expect(error).toBeInstanceOf(OnePasswordApiError)
    expect(error.message).toBe(
      '1Password Connect API error 400: Validation failed for "[redacted]" ([redacted])',
    )
    const telemetry = JSON.stringify(trackBondFailure.mock.calls, (_key, value: unknown) =>
      value instanceof Error ? { name: value.name, message: value.message } : value,
    )
    expect(telemetry).not.toMatch(/hunter2|op-token/)
    expect(trackBondFailure.mock.calls[0][0]).toMatchObject({
      bond: 'secrets-1password',
      operation: 'set',
      detail: 'status 400',
    })
  })
})

describe('delete', () => {
  it('deletes the item titled with the key', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBe('sk_live_123')
    await provider.delete('STRIPE_SECRET_KEY')
    expect(requests().slice(3)).toEqual([
      'GET /vaults',
      'GET /vaults/vlt1/items',
      'DELETE /vaults/vlt1/items/itm1',
    ])
    expect((mockFetch.mock.calls[5][1] as RequestInit).body).toBeUndefined()
    await expect(provider.get('STRIPE_SECRET_KEY')).resolves.toBeUndefined()
  })

  it('does nothing when no item has the title', async () => {
    await createOnePasswordProvider().delete('MISSING_KEY')
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults/vlt1/items'])
  })

  it('refuses to delete when several items share the title', async () => {
    state.items.copy = { ...state.items.itm2, id: 'copy' }
    await expect(createOnePasswordProvider().delete('API_TOKEN')).rejects.toBeInstanceOf(
      OnePasswordLookupError,
    )
    expect(requests().some((request) => request.startsWith('DELETE'))).toBe(false)
  })
})

describe('list', () => {
  it('returns unique, sorted titles of active items', async () => {
    state.items.copy = { ...state.items.itm2, id: 'copy' }
    await expect(createOnePasswordProvider().list()).resolves.toEqual([
      'API_TOKEN',
      'NOTE_SECRET',
      'Primary database',
      'STRIPE_SECRET_KEY',
    ])
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults/vlt1/items'])
  })
})

describe('getFields', () => {
  it('maps field label -> value, falling back to the field ID', async () => {
    const fields = await createOnePasswordProvider().getFields('Primary database')
    expect(fields).toBeDefined()
    expect(Object.getPrototypeOf(fields)).toBeNull()
    expect({ ...fields }).toEqual({
      server: 'db.internal',
      port: '5432',
      user: 'app',
      dup: '6543',
    })
  })

  it('returns undefined when no item has the title', async () => {
    await expect(createOnePasswordProvider().getFields('MISSING_KEY')).resolves.toBeUndefined()
  })
})

describe('isAvailable', () => {
  it('confirms the host, the token and vault access with a fresh vault lookup', async () => {
    const provider = createOnePasswordProvider()
    await expect(provider.isAvailable()).resolves.toBe(true)
    await expect(provider.isAvailable()).resolves.toBe(true)
    expect(requests()).toEqual(['GET /vaults', 'GET /vaults'])
  })

  it('returns false and reports the failure for missing settings, denials and network errors', async () => {
    const provider = createOnePasswordProvider()
    process.env.OP_CONNECT_VAULT = 'Nope'
    await expect(provider.isAvailable()).resolves.toBe(false)
    process.env.OP_CONNECT_VAULT = 'Production'
    state.override = () => new Response('', { status: 403 })
    await expect(provider.isAvailable()).resolves.toBe(false)
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(provider.isAvailable()).resolves.toBe(false)
    delete process.env.OP_CONNECT_HOST
    await expect(provider.isAvailable()).resolves.toBe(false)
    expect(
      trackBondFailure.mock.calls.map(([event]) => [event.operation, event.error.name]),
    ).toEqual([
      ['isAvailable', 'OnePasswordLookupError'],
      ['isAvailable', 'OnePasswordHttp403'],
      ['isAvailable', 'OnePasswordNetworkError'],
      ['isAvailable', 'OnePasswordNotConfigured'],
    ])
  })
})

describe('syncToEnv', () => {
  it('copies found secrets into process.env and leaves missing ones unset', async () => {
    await createOnePasswordProvider().syncToEnv(['STRIPE_SECRET_KEY', 'API_TOKEN', 'MISSING_KEY'])
    expect(process.env.STRIPE_SECRET_KEY).toBe('sk_live_123')
    expect(process.env.API_TOKEN).toBe('cred-xyz')
    expect(process.env.MISSING_KEY).toBeUndefined()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('never throws: logs the failure without values, reports it and leaves env untouched', async () => {
    process.env.STRIPE_SECRET_KEY = 'existing'
    state.override = (_method, path) =>
      path === '/vaults/vlt1/items/itm2'
        ? Response.json({ status: 500, message: 'boom' }, { status: 500 })
        : undefined
    await expect(
      createOnePasswordProvider().syncToEnv(['STRIPE_SECRET_KEY', 'API_TOKEN']),
    ).resolves.toBeUndefined()
    expect(process.env.STRIPE_SECRET_KEY).toBe('existing')
    expect(process.env.API_TOKEN).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledOnce()
    const [message, error] = logger.warn.mock.calls[0]
    expect(message).toBe('Failed to sync secrets from 1Password:')
    expect(error).toBeInstanceOf(OnePasswordApiError)
    expect(String((error as Error).message)).not.toMatch(/sk_live|cred-xyz/)
    expect(trackBondFailure).toHaveBeenCalledOnce()
    expect(trackBondFailure.mock.calls[0][0].operation).toBe('syncToEnv')
  })
})

describe('failure telemetry', () => {
  it('reports every failed operation exactly once, by status only, with redirects refused', async () => {
    state.override = () => new Response(`private-reply sk_live_123 ${TOKEN}`, { status: 503 })
    const provider = createOnePasswordProvider()
    await expect(provider.get('STRIPE_SECRET_KEY')).rejects.toMatchObject({
      name: 'OnePasswordApiError',
      status: 503,
      code: 'server_error',
    })
    await expect(provider.getMany(['A'])).rejects.toBeInstanceOf(OnePasswordApiError)
    await expect(provider.set('A', 'private-value')).rejects.toThrow('503')
    await expect(provider.delete('A')).rejects.toThrow('503')
    await expect(provider.list()).rejects.toThrow('503')
    await expect(provider.getFields('A')).rejects.toThrow('503')
    await expect(provider.isAvailable()).resolves.toBe(false)
    await expect(provider.syncToEnv(['A'])).resolves.toBeUndefined()

    expect(trackBondFailure.mock.calls.map(([event]) => event.operation)).toEqual([
      'get',
      'getMany',
      'set',
      'delete',
      'list',
      'getFields',
      'isAvailable',
      'syncToEnv',
    ])
    for (const [event] of trackBondFailure.mock.calls) {
      expect(event.bond).toBe('secrets-1password')
      expect(event.detail).toBe('status 503')
      expect(event.error).toBeInstanceOf(Error)
      expect(event.error.name).toBe('OnePasswordHttp503')
      expect(event.error.message).toBe('1Password Connect returned HTTP 503 (server_error).')
    }
    for (const [, init] of mockFetch.mock.calls as [string, RequestInit][]) {
      expect(init.redirect).toBe('error')
    }
  })

  it('reports a network failure without the original error text', async () => {
    mockFetch.mockRejectedValue(new TypeError(`Invalid header value: Bearer ${TOKEN}`))
    const error = await rejectionOf(createOnePasswordProvider().get('API_TOKEN'))
    expect(error).toBeInstanceOf(OnePasswordNetworkError)
    expect(error.message).not.toContain(TOKEN)
    const [event] = trackBondFailure.mock.calls[0]
    expect(event).toEqual({ bond: 'secrets-1password', operation: 'get', error })
  })

  it('reports an invalid success response without quoting it', async () => {
    state.override = (_method, path) =>
      path === '/vaults/vlt1/items' ? Response.json({ secret: 'sk_live_123' }) : undefined
    const error = await rejectionOf(createOnePasswordProvider().get('API_TOKEN'))
    expect(error).toBeInstanceOf(OnePasswordResponseError)
    expect(error.message).toBe('1Password Connect returned an invalid item list.')
    expect(trackBondFailure.mock.calls[0][0].error).toBe(error)
  })

  it('reports errors it did not construct by name only', async () => {
    mockFetch.mockResolvedValueOnce({
      text: () => Promise.resolve(''),
      get ok(): boolean {
        throw new RangeError('unexpected sk_live_123')
      },
    })
    await expect(createOnePasswordProvider().get('API_TOKEN')).rejects.toThrow(RangeError)
    expect(trackBondFailure.mock.calls[0][0]).toEqual({
      bond: 'secrets-1password',
      operation: 'get',
      error: { name: 'RangeError' },
    })
  })
})
