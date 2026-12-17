/**
 * Sentry DSN parsing and envelope endpoint construction.
 *
 * @module
 */

import type { ParsedDsn } from './types.js'

/** Sentry public keys are 32 hex characters; accept any alphanumeric key so self-hosted variants work. */
const PUBLIC_KEY = /^[A-Za-z0-9]+$/
const PROJECT_ID = /^\d+$/

/**
 * Parses a Sentry client DSN of the form
 * `https://<publicKey>@<host>[:port][/path]/<projectId>`.
 *
 * @param dsn - The DSN text.
 * @returns The parsed DSN, or `null` when the text is not a valid DSN.
 */
export const parseDsn = (dsn: string): ParsedDsn | null => {
  let url: URL
  try {
    url = new URL(dsn.trim())
  } catch (_error) {
    // Not a URL at all: the caller reports it as an invalid DSN.
    return null
  }
  const protocol = url.protocol.slice(0, -1)
  if (protocol !== 'http' && protocol !== 'https') return null
  if (!PUBLIC_KEY.test(url.username)) return null
  const segments = url.pathname.split('/').filter(Boolean)
  const projectId = segments.pop()
  if (projectId === undefined || !PROJECT_ID.test(projectId)) return null
  return {
    protocol,
    publicKey: url.username,
    host: url.host,
    path: segments.length > 0 ? `/${segments.join('/')}` : '',
    projectId,
    hasSecretKey: url.password !== '',
  }
}

/**
 * Builds the envelope ingestion URL for a parsed DSN. Authentication travels
 * in the query string (`sentry_key`), so the request needs no custom headers
 * and no CORS preflight; a legacy secret key is never included.
 *
 * @param dsn - The parsed DSN.
 * @returns `<protocol>://<host><path>/api/<projectId>/envelope/?sentry_key=<publicKey>&sentry_version=7`.
 */
export const envelopeEndpoint = (dsn: ParsedDsn): string =>
  `${dsn.protocol}://${dsn.host}${dsn.path}/api/${dsn.projectId}/envelope/` +
  `?sentry_key=${dsn.publicKey}&sentry_version=7`
