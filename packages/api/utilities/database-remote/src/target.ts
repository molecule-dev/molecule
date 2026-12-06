/**
 * What a registered database may make this process do.
 *
 * A connection URL a person supplies is read as a server address and nothing
 * else: the scheme of its engine, a user name, a password, a host, a port, a
 * database name, and one TLS setting. Everything else a connection string can
 * carry is refused, because the drivers act on it: a `socket:` scheme makes the
 * Postgres driver open a Unix socket from the path and read no address at all,
 * a `host=` setting moves the target away from the URL's own host, an `sslkey=`
 * makes the driver read a file on this machine, and a path in place of a host
 * opens a Unix socket.
 *
 * The host is judged by the address rules the uptime probe dials by
 * (`isDialable` in `@molecule/api-uptime`), and the driver is handed the
 * checked address itself. A host that answers with a public address and then a
 * private one has nothing left to resolve.
 *
 * A SQLite file may only be inside a directory the app named.
 *
 * @module
 */

import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns'
import { realpathSync } from 'node:fs'
import net from 'node:net'
import { basename, dirname, join, resolve, sep } from 'node:path'
import tls from 'node:tls'

import { isDialable } from '@molecule/api-uptime'

import { RemoteDbError } from './types.js'

/** How a host name is resolved. A test can supply the addresses. */
export type Resolve = (hostname: string) => Promise<LookupAddress[]>

/** TLS checks for a connection the URL alone cannot carry. */
export interface ServerTls {
  rejectUnauthorized: boolean
  checkServerIdentity?: typeof tls.checkServerIdentity
}

/** A server to dial: a connection URL built only from what was judged. */
export interface ServerTarget {
  connectionString: string
  ssl?: ServerTls
}

const resolveAll: Resolve = (hostname) =>
  new Promise((resolvePromise, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error)
      else resolvePromise(addresses)
    })
  })

/** The Postgres TLS modes the URL itself carries. */
const PG_TLS = new Set(['disable', 'prefer', 'require', 'verify-ca', 'verify-full'])

/**
 * The schemes each engine's URL may start with. A URL is read with its
 * engine's own scheme and no other: the Postgres driver dials nothing a
 * `socket:` URL names, it opens a Unix socket from the URL's path instead.
 */
const SCHEMES = {
  postgresql: ['postgres:', 'postgresql:'],
  mysql: ['mysql:', 'mariadb:'],
} as const

const invalid = (message: string): RemoteDbError => new RemoteDbError('invalid-config', message)

const refused = (): RemoteDbError =>
  new RemoteDbError(
    'refused-target',
    'This database is at a private, loopback or link-local address, so it was not connected. ' +
      'Pass `allowPrivateNetworks: true` to connectRemote to reach databases inside your own network.',
  )

/** Whether a JSON string is an object (a TLS settings object for MySQL). */
const isJsonObject = (value: string): boolean => {
  if (!value.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch (_error) {
    return false
  }
}

/** The one setting a URL may keep, per engine, or a refusal naming what it may not. */
function keptSetting(
  key: string,
  value: string,
  engine: 'postgresql' | 'mysql',
  host: string,
): { setting?: [string, string]; ssl?: ServerTls } {
  if (engine === 'postgresql' && key === 'sslmode' && PG_TLS.has(value)) {
    // The dial goes to an address, so the certificate is checked against the
    // host that was named instead of the address.
    return value === 'verify-full'
      ? {
          ssl: {
            rejectUnauthorized: true,
            checkServerIdentity: (_address, cert) => tls.checkServerIdentity(host, cert),
          },
        }
      : { setting: [key, value] }
  }
  if (
    engine === 'mysql' &&
    key === 'ssl' &&
    (value === 'true' || value === 'false' || isJsonObject(value))
  ) {
    return { setting: [key, value] }
  }
  return {}
}

/**
 * Read a connection URL as a server address and refuse everything else in it.
 *
 * @param url - The connection URL a person supplied.
 * @param engine - Which driver will dial it.
 * @param options - Whether private networks may be reached, and how names resolve.
 * @returns The URL to hand the driver, built from what was judged.
 * @throws {RemoteDbError} `invalid-config` for anything in the URL that is not
 *   a server address, `refused-target` for a private address, and
 *   `connection-failed` for a name that does not resolve.
 */
export async function serverTarget(
  url: string,
  engine: 'postgresql' | 'mysql',
  options: { allowPrivateNetworks?: boolean; resolve?: Resolve } = {},
): Promise<ServerTarget> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (_error) {
    throw invalid(
      'connection.url must be a URL that names one server, such as postgresql://user:password@host:5432/database.',
    )
  }
  // Judged before anything else: the driver reads the address only from a URL of its own scheme.
  if (!(SCHEMES[engine] as readonly string[]).includes(parsed.protocol)) {
    const shown = (SCHEMES[engine] as readonly string[]).map((s) => `"${s}//"`).join(' or ')
    throw invalid(
      `connection.url must start with ${shown}. ` +
        (engine === 'postgresql'
          ? 'The Postgres driver opens a socket on this machine for a "socket://" URL, so no other scheme is accepted.'
          : 'No other scheme is accepted.'),
    )
  }
  // The drivers decode the host, so a percent-encoded path must be judged as the path it is.
  let host: string
  try {
    host = decodeURIComponent(parsed.hostname.replace(/^\[|\]$/g, ''))
  } catch (_error) {
    throw invalid('connection.url must name a server host.')
  }
  if (host.includes(',')) {
    throw invalid(
      'connection.url names several servers. This utility connects to one, so use a URL with a single server.',
    )
  }
  if (host === '' || host.includes('/') || host.includes('\\')) {
    throw invalid(
      'connection.url must name a server host. A path or a Unix socket is not accepted.',
    )
  }

  const settings: [string, string][] = []
  const seen = new Set<string>()
  let ssl: ServerTls | undefined
  for (const [key, value] of parsed.searchParams) {
    if (seen.has(key)) {
      throw invalid(`connection.url carries "${key}" more than once.`)
    }
    seen.add(key)
    const kept = keptSetting(key, value, engine, host)
    if (kept.ssl) ssl = kept.ssl
    if (kept.setting) settings.push(kept.setting)
    if (!kept.ssl && !kept.setting) {
      throw invalid(
        `connection.url carries a setting this utility does not pass to the driver: "${key}". ` +
          (engine === 'postgresql' ? 'Only sslmode is kept.' : 'Only ssl is kept.') +
          " Put anything else in the database user's own settings.",
      )
    }
  }

  const address = options.allowPrivateNetworks
    ? null
    : await publicAddress(host, options.resolve ?? resolveAll)

  const target = new URL(`${parsed.protocol}//placeholder.invalid`)
  target.username = parsed.username
  target.password = parsed.password
  target.hostname = address
    ? address.family === 6
      ? `[${address.address}]`
      : address.address
    : parsed.hostname
  if (parsed.port) target.port = parsed.port
  target.pathname = parsed.pathname
  for (const [key, value] of settings) target.searchParams.set(key, value)

  return { connectionString: target.toString(), ...(ssl ? { ssl } : {}) }
}

/** The public address `host` is (written as one) or resolves to, or a refusal. */
async function publicAddress(host: string, resolveName: Resolve): Promise<LookupAddress> {
  // An address written in the URL is judged as it is: no resolver is asked.
  const family = net.isIP(host.replace(/^\[|\]$/g, ''))
  let addresses: LookupAddress[]
  if (family !== 0) {
    addresses = [{ address: host.replace(/^\[|\]$/g, ''), family }]
  } else {
    try {
      addresses = await resolveName(host)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteDbError('connection-failed', `Could not resolve ${host}: ${message}`, {
        cause: error,
      })
    }
  }
  if (addresses.length === 0 || !isDialable(addresses)) throw refused()
  return addresses[0]!
}

/**
 * The path a SQLite file may be opened at, or a refusal.
 *
 * @param url - The file path a person supplied. `:memory:` is always allowed.
 * @param roots - The directories the app said files may live in.
 * @returns The file's real path.
 * @throws {RemoteDbError} `invalid-config` when no directory was named, or the
 *   file is outside every one of them.
 */
export function sqliteFileWithin(url: string, roots: readonly string[]): string {
  if (url === ':memory:') return url
  if (roots.length === 0) {
    throw invalid(
      'SQLite files are refused until the app names the directories they may live in. ' +
        'Pass `sqliteRoots` to connectRemote.',
    )
  }
  const file = realPath(resolve(url))
  const inside = roots.some((root) => {
    const base = realPath(resolve(root))
    return file === base || file.startsWith(base + sep)
  })
  if (!inside) {
    throw invalid('The SQLite file is outside the directories named in `sqliteRoots`.')
  }
  return file
}

/** A file's real path, judged by the nearest directory that exists when it does not yet. */
function realPath(file: string): string {
  try {
    return realpathSync(file)
  } catch (_error) {
    return file === dirname(file) ? file : join(realPath(dirname(file)), basename(file))
  }
}
