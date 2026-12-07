/**
 * What a registered database may make this process do. A server URL is
 * judged and pinned before anything is dialed, and a SQLite file stays inside
 * the directories the app named. Resolution is supplied by the tests.
 *
 * @module
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { connectRemote } from '../connect.js'
import { RemoteDbError } from '../types.js'

/** A password with characters a URL has to encode, already encoded. */
const PASSWORD = encodeURIComponent('p@ss:word')
const PUBLIC = [{ address: '93.184.216.34', family: 4 }]
const DB = 'postgresql://reader@db.example.com:5432/analytics'

type Address = { address: string; family: number }

/** Driver hooks that resolve names to `addresses` and never touch a network or a file. */
function harness(addresses: Address[] | (() => Promise<Address[]>)) {
  const client = { release: vi.fn() }
  const pool = {
    connect: vi.fn().mockResolvedValue(client),
    query: vi.fn().mockResolvedValue({ rows: [{ '1': 1 }], rowCount: 1 }),
    end: vi.fn().mockResolvedValue(undefined),
  }
  const sqlite = vi.fn(() => ({}))
  const resolve = vi.fn(typeof addresses === 'function' ? addresses : async () => addresses)
  return {
    pool,
    sqlite,
    resolve,
    hooks: {
      pgPoolFactory: vi.fn(() => pool),
      mysqlPoolFactory: vi.fn(() => pool),
      sqliteFactory: sqlite,
      resolve,
    },
  }
}

/** What was handed to the Postgres driver, or the refusal. */
async function postgres(
  url: string,
  options: { allowPrivateNetworks?: boolean } = {},
  addresses: Address[] | (() => Promise<Address[]>) = PUBLIC,
) {
  const h = harness(addresses)
  const outcome = await connectRemote({ url, type: 'postgresql' }, h.hooks, options).then(
    () => null,
    (error: RemoteDbError) => error,
  )
  return {
    outcome,
    config: h.hooks.pgPoolFactory.mock.calls[0]?.[0] as
      | undefined
      | {
          connectionString: string
          ssl?: { rejectUnauthorized?: boolean; checkServerIdentity?: unknown }
        },
    h,
  }
}

async function refused(url: string, code: string): Promise<void> {
  const h = harness(PUBLIC)
  const outcome = await connectRemote({ url, type: 'postgresql' }, h.hooks).then(
    () => null,
    (error: RemoteDbError) => error,
  )
  expect(outcome, url).toBeInstanceOf(RemoteDbError)
  expect((outcome as RemoteDbError).code, url).toBe(code)
  expect(h.hooks.pgPoolFactory, url).not.toHaveBeenCalled()
  expect(h.pool.connect, url).not.toHaveBeenCalled()
}

describe('a server URL is judged before anything is dialed', () => {
  it.each([
    'postgresql://reader@127.0.0.1:5432/app',
    'postgresql://reader@169.254.169.254:8080/latest/meta-data/iam/security-credentials/',
    'postgresql://reader@10.0.0.1:6379/',
    'postgresql://reader@192.168.1.1:22/',
    'postgresql://reader@172.16.0.1:5432/',
    'postgresql://reader@100.64.0.1/',
    'postgresql://reader@[::1]:5432/',
    'postgresql://reader@[::ffff:127.0.0.1]:5432/',
    'postgresql://reader@[fd00::1]:5432/',
    'mysql://reader@127.0.0.1:3306/',
    'mysql://reader@169.254.169.254/',
  ])('EXPLOIT BLOCKED: refuses a private address %s', async (url) => {
    const h = harness(PUBLIC)
    const outcome = await connectRemote(
      { url, type: url.startsWith('mysql') ? 'mysql' : 'postgresql' },
      h.hooks,
    ).then(
      () => null,
      (error: RemoteDbError) => error,
    )
    expect(outcome).toBeInstanceOf(RemoteDbError)
    expect((outcome as RemoteDbError).code).toBe('refused-target')
    expect(h.hooks.pgPoolFactory).not.toHaveBeenCalled()
    expect(h.hooks.mysqlPoolFactory).not.toHaveBeenCalled()
  })

  it('EXPLOIT BLOCKED: refuses a name with any private address among its answers', async () => {
    const { outcome } = await postgres(DB, {}, [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    expect((outcome as RemoteDbError).code).toBe('refused-target')
  })

  it('EXPLOIT BLOCKED: refuses a name that resolves to loopback', async () => {
    const { outcome } = await postgres(DB, {}, [{ address: '127.0.0.1', family: 4 }])
    expect((outcome as RemoteDbError).code).toBe('refused-target')
  })

  it('EXPLOIT BLOCKED: a host cannot rebind to a private address after the check', async () => {
    // Public for the check, private for every lookup after it: the driver is
    // handed the checked address itself, so it has nothing left to resolve.
    let lookups = 0
    const { config, h } = await postgres(DB, {}, async () =>
      ++lookups === 1 ? PUBLIC : [{ address: '10.0.0.5', family: 4 }],
    )
    expect(config?.connectionString).toBe('postgresql://reader@93.184.216.34:5432/analytics')
    expect(h.resolve).toHaveBeenCalledTimes(1)
  })

  it('keeps the credentials, port, database name and TLS mode, and nothing else of the URL', async () => {
    // A setting this utility cannot vouch for is refused, not passed to the driver.
    const unknown = await postgres(
      'postgresql://reader@db.example.com:5432/analytics?schema=reporting',
    )
    expect((unknown.outcome as RemoteDbError).code).toBe('invalid-config')

    const kept = await postgres(
      `postgresql://reader:${PASSWORD}@db.example.com:5432/analytics?sslmode=require#frag`,
    )
    expect(kept.outcome).toBeNull()
    expect(kept.config?.connectionString).toBe(
      `postgresql://reader:${PASSWORD}@93.184.216.34:5432/analytics?sslmode=require`,
    )
  })

  it('dials an IPv6 server at its address', async () => {
    const { config } = await postgres(DB, {}, [
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ])
    expect(config?.connectionString).toBe(
      'postgresql://reader@[2606:2800:220:1:248:1893:25c8:1946]:5432/analytics',
    )
  })

  it.each([
    // The driver lets a `host` setting move the target away from the URL's own host.
    'postgresql://reader@db.example.com/analytics?host=127.0.0.1',
    'postgresql://reader@db.example.com/analytics?hostaddr=169.254.169.254',
    'postgresql://reader@db.example.com/analytics?HOST=localhost',
    // …and reads the files a connection string names.
    'postgresql://reader@db.example.com/analytics?sslkey=/etc/passwd',
    'postgresql://reader@db.example.com/analytics?sslcert=/etc/passwd',
    'postgresql://reader@db.example.com/analytics?sslrootcert=/etc/passwd',
    // …and opens a Unix socket for a host that is a path, or for no host at all.
    'postgresql:///analytics?host=/var/run/postgresql',
    'postgresql://%2Fvar%2Frun%2Fpostgresql/analytics',
    'socket:/var/run/postgresql?db=analytics',
    '/var/run/postgresql analytics',
    'postgresql://',
    // A setting this utility cannot vouch for is not passed through.
    'postgresql://reader@db.example.com/analytics?options=-c%20statement_timeout%3D0',
    'postgresql://reader@db.example.com/analytics?sslmode=whatever',
    'postgresql://reader@db.example.com/analytics?application_name=admin',
    // The key/value form has no URL to judge.
    'host=db.example.com port=5432 dbname=analytics',
    '',
    'not a url',
  ])('EXPLOIT BLOCKED: refuses the connection string "%s"', async (url) => {
    await refused(url, 'invalid-config')
  })

  it('EXPLOIT BLOCKED: refuses the MySQL settings that change where or how it connects', async () => {
    for (const url of [
      'mysql://reader@db.example.com/analytics?socketPath=/var/run/mysqld.sock',
      'mysql://reader@db.example.com/analytics?localInfile=true',
      'mysql://reader@db.example.com/analytics?multipleStatements=true',
      'mysql://reader@db.example.com/analytics?ssl=not-a-profile',
    ]) {
      const h = harness(PUBLIC)
      const outcome = await connectRemote({ url, type: 'mysql' }, h.hooks).then(
        () => null,
        (error: RemoteDbError) => error,
      )
      expect((outcome as RemoteDbError)?.code, url).toBe('invalid-config')
      expect(h.hooks.mysqlPoolFactory, url).not.toHaveBeenCalled()
    }
  })

  it('pins a MySQL server to its checked address and keeps its ssl setting', async () => {
    const h = harness(PUBLIC)
    await connectRemote(
      {
        url: 'mysql://reader@db.example.com:3307/analytics?ssl=%7B%22rejectUnauthorized%22%3Afalse%7D',
        type: 'mysql',
      },
      h.hooks,
    )
    expect(h.hooks.mysqlPoolFactory.mock.calls[0]![0]).toEqual({
      uri: 'mysql://reader@93.184.216.34:3307/analytics?ssl=%7B%22rejectUnauthorized%22%3Afalse%7D',
      connectionLimit: 4,
      multipleStatements: false,
    })
  })

  it('reads a mariadb: URL for MySQL, as the driver does', async () => {
    const h = harness(PUBLIC)
    await connectRemote(
      { url: 'mariadb://reader@db.example.com/analytics', type: 'mysql' },
      h.hooks,
    )
    expect((h.hooks.mysqlPoolFactory.mock.calls[0]![0] as { uri: string }).uri).toBe(
      'mariadb://reader@93.184.216.34/analytics',
    )
  })

  it.each([
    // The Postgres driver opens a socket on this machine for a `socket:` URL and reads no
    // server address from it, so the address that was judged is never the one that is dialed.
    'socket://postgres@93.184.216.34/var/run/postgresql',
    'socket://postgres@db.example.com/var/run/postgresql',
    'file:///var/run/postgresql',
    'http://reader@db.example.com/analytics',
    'mysql://reader@db.example.com/analytics',
  ])(
    'EXPLOIT BLOCKED: refuses a Postgres URL that starts with no Postgres scheme: %s',
    async (url) => {
      for (const options of [{}, { allowPrivateNetworks: true }] as const) {
        const { outcome, h } = await postgres(url, options)
        expect((outcome as RemoteDbError)?.code, url).toBe('invalid-config')
        expect((outcome as RemoteDbError)?.message, url).toContain('postgresql://')
        expect(h.hooks.pgPoolFactory, url).not.toHaveBeenCalled()
        expect(h.resolve, url).not.toHaveBeenCalled()
      }
    },
  )

  it.each([
    'socket://reader@93.184.216.34/analytics',
    'postgresql://reader@93.184.216.34/analytics',
  ])('EXPLOIT BLOCKED: refuses a MySQL URL that starts with no MySQL scheme: %s', async (url) => {
    const h = harness(PUBLIC)
    const outcome = await connectRemote({ url, type: 'mysql' }, h.hooks).then(
      () => null,
      (error: RemoteDbError) => error,
    )
    expect((outcome as RemoteDbError)?.code, url).toBe('invalid-config')
    expect((outcome as RemoteDbError)?.message, url).toContain('mysql://')
    expect(h.hooks.mysqlPoolFactory, url).not.toHaveBeenCalled()
  })

  it('verifies the certificate against the host that was named, not the address dialed', async () => {
    const check = vi.spyOn(tls, 'checkServerIdentity').mockImplementation(() => undefined)
    const { config } = await postgres(`${DB}?sslmode=verify-full`)
    expect(config?.ssl?.rejectUnauthorized).toBe(true)
    ;(config!.ssl!.checkServerIdentity as (host: string, cert: unknown) => unknown)(
      '93.184.216.34',
      {},
    )
    expect(check).toHaveBeenCalledWith('db.example.com', {})
    expect(config?.connectionString).not.toContain('sslmode')
    check.mockRestore()
  })

  it('reports a name that does not resolve as a connection failure', async () => {
    const { outcome } = await postgres(DB, {}, async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND db.example.com'), {
        code: 'ENOTFOUND',
      })
    })
    expect((outcome as RemoteDbError).code).toBe('connection-failed')
    expect((outcome as RemoteDbError).message).toContain('ENOTFOUND')
  })

  it('reads a private address when the app allows private networks', async () => {
    const { config, h } = await postgres('postgresql://reader@10.0.0.5:5432/app', {
      allowPrivateNetworks: true,
    })
    expect(config?.connectionString).toBe('postgresql://reader@10.0.0.5:5432/app')
    expect(h.resolve).not.toHaveBeenCalled()
  })

  it('refuses a URL that names several servers, and says so', async () => {
    // Each server would have to be judged on its own, and the driver dials one checked address.
    for (const url of [
      'postgresql://reader@a.example.com:5432,b.example.com:5432/app',
      'postgresql://reader@a.example.com,b.example.com/app',
      'postgresql://reader@a.example.com,b.example.com/app?target_session_attrs=read-write',
    ]) {
      for (const options of [{}, { allowPrivateNetworks: true }] as const) {
        const { outcome, h } = await postgres(url, options)
        expect((outcome as RemoteDbError)?.code, url).toBe('invalid-config')
        expect((outcome as RemoteDbError)?.message, url).toMatch(/one server|several servers/)
        expect(h.hooks.pgPoolFactory, url).not.toHaveBeenCalled()
        expect(h.resolve, url).not.toHaveBeenCalled()
      }
    }
  })
})

describe('a SQLite file stays inside the directories the app named', () => {
  let home: string
  let roots: string[]

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'database-remote-'))
    mkdirSync(join(home, 'allowed'))
    writeFileSync(join(home, 'allowed', 'app.db'), 'sqlite format 3')
    writeFileSync(join(home, 'secret.db'), 'sqlite format 3')
    symlinkSync(join(home, 'secret.db'), join(home, 'allowed', 'link.db'))
    roots = [join(home, 'allowed')]
  })

  afterEach(async () => {
    await rmSync(home, { recursive: true, force: true })
  })

  /** The path handed to SQLite, or the refusal. */
  async function open(
    url: string,
    sqliteRoots?: readonly string[],
  ): Promise<{ path: string | null; error: RemoteDbError | null }> {
    const h = harness(PUBLIC)
    const outcome = await connectRemote(
      { url, type: 'sqlite' },
      h.hooks,
      sqliteRoots ? { sqliteRoots } : {},
    ).then(
      () => null,
      (error: RemoteDbError) => error,
    )
    return { path: h.sqlite.mock.calls[0]?.[0] ?? null, error: outcome }
  }

  it('EXPLOIT BLOCKED: opens no file until the app names the directories', async () => {
    expect((await open(join(home, 'secret.db'))).error?.code).toBe('invalid-config')
    expect((await open('/etc/passwd')).error?.code).toBe('invalid-config')
  })

  it('EXPLOIT BLOCKED: opens no file outside those directories', async () => {
    expect((await open(join(home, 'secret.db'), roots)).error?.code).toBe('invalid-config')
    expect((await open(join(home, 'allowed', '..', 'secret.db'), roots)).error?.code).toBe(
      'invalid-config',
    )
    expect((await open('/etc/passwd', roots)).error?.code).toBe('invalid-config')
  })

  it('EXPLOIT BLOCKED: a link inside a directory does not lead out of it', async () => {
    expect((await open(join(home, 'allowed', 'link.db'), roots)).error?.code).toBe('invalid-config')
  })

  it('opens a file inside them, at its real path', async () => {
    const opened = await open(join(home, 'allowed', '..', 'allowed', 'app.db'), roots)
    expect(opened.error).toBeNull()
    expect(opened.path).toBe(join(home, 'allowed', 'app.db'))
  })

  it('always allows the anonymous in-memory database', async () => {
    expect((await open(':memory:')).path).toBe(':memory:')
    expect((await open(':memory:', roots)).path).toBe(':memory:')
  })
})
