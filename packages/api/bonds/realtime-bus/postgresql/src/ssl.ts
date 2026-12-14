/**
 * Verify-by-default TLS derivation for PostgreSQL `LISTEN`/`NOTIFY` connections,
 * matching `@molecule/api-database-postgresql`'s `deriveSsl` rules so the
 * realtime bus and the database pool use identical TLS semantics.
 *
 * @module
 */

import { readFileSync } from 'node:fs'

import type pg from 'pg'

import { getLogger } from '@molecule/api-bond'

/**
 * Returns `true` when the connection URL points at a local or explicitly no-SSL
 * Postgres instance (`localhost`, `127.0.0.1`, `::1`, unix socket, or
 * `sslmode=disable`).
 *
 * @param url - PostgreSQL connection URL.
 * @returns `true` if TLS should not be negotiated.
 */
export const isLocalPostgresUrl = (url: string): boolean => {
  if (url.startsWith('postgres:///') || url.startsWith('postgresql:///')) {
    return true
  }
  try {
    const parsed = new URL(url)
    if (parsed.searchParams.get('sslmode') === 'disable') {
      return true
    }
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch (_error) {
    // Malformed URLs fail closed with TLS verification enabled.
    return false
  }
}

let warnedRelaxed = false

/**
 * Derives `pg` `ssl` config from a PostgreSQL connection URL (verify-by-default):
 * 1. Local / `sslmode=disable` → `false`.
 * 2. `PGSSLROOTCERT` set → `{ ca, rejectUnauthorized: true }`.
 * 3. `DATABASE_SSL_REJECT_UNAUTHORIZED=false` or `sslmode=no-verify` →
 *    `{ rejectUnauthorized: false }` (logged once).
 * 4. Remote default → `true` (verify against system CA store).
 *
 * @param databaseUrl - PostgreSQL connection URL.
 * @returns `pg` `ssl` option value.
 */
export const deriveRealtimeSsl = (databaseUrl: string): pg.ConnectionConfig['ssl'] => {
  if (isLocalPostgresUrl(databaseUrl)) {
    return false
  }

  const caPath = process.env.PGSSLROOTCERT
  if (caPath) {
    try {
      return { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true }
    } catch (error) {
      getLogger().error(
        `[api-realtime-bus-postgresql] Could not read PGSSLROOTCERT (${caPath}); falling back to system CA verification.`,
        { error },
      )
    }
  }

  const optedOut =
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false' ||
    databaseUrl.includes('sslmode=no-verify')
  if (optedOut) {
    if (!warnedRelaxed) {
      warnedRelaxed = true
      getLogger().warn(
        '[api-realtime-bus-postgresql] TLS certificate verification is DISABLED ' +
          '(DATABASE_SSL_REJECT_UNAUTHORIZED=false or sslmode=no-verify). Set PGSSLROOTCERT for a private CA.',
      )
    }
    return { rejectUnauthorized: false }
  }

  return true
}
