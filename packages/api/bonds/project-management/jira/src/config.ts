/**
 * Reads and checks the Jira configuration from the environment. Every value
 * is read on EACH call — never at import time — so secrets resolved into
 * `process.env` after this module loads are honored.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The REST API v3 path every Jira Cloud site serves. */
export const JIRA_API_PATH = '/rest/api/3'

/** The capability named in "not configured" errors. */
const CAPABILITY = 'Project management'

/**
 * A DNS hostname: dot-separated labels of letters, digits and inner hyphens,
 * at least two labels, at most 253 characters.
 */
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Hosts where a plain-http `JIRA_BASE_URL` is allowed (a local test double). */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** The resolved configuration one request uses. */
export interface JiraConfig {
  /** The REST API base URL, without a trailing slash (e.g. `https://acme.atlassian.net/rest/api/3`). */
  baseUrl: string
  /** The site URL issue links are built on (e.g. `https://acme.atlassian.net`). */
  siteUrl: string
  /** The `Authorization` header value. */
  authorization: string
}

/**
 * Checks a `JIRA_DOMAIN` value: a bare hostname such as `acme.atlassian.net`.
 * A scheme, credentials, a port, a path, a query or a fragment is refused with
 * a message naming the fix, so the token is only ever sent to the host the
 * value names.
 * @param value - The configured value.
 * @returns The hostname, trimmed and lower-cased.
 * @throws {Error} When the value is not a bare hostname.
 */
export const validateJiraDomain = (value: string): string => {
  const domain = value.trim().toLowerCase()
  const fix = 'JIRA_DOMAIN must be the site hostname only, e.g. acme.atlassian.net'
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(domain)) {
    throw new Error(
      `${fix} — without a scheme such as https:// (set JIRA_BASE_URL for a full API URL).`,
    )
  }
  if (domain.includes('@')) throw new Error(`${fix} — without credentials (user@ or user:pass@).`)
  if (/[/?#\\]/.test(domain)) throw new Error(`${fix} — without a path, query or fragment.`)
  if (domain.includes(':')) throw new Error(`${fix} — without a port.`)
  if (!HOSTNAME.test(domain)) {
    throw new Error(`${fix}; got a value that is not a valid hostname.`)
  }
  return domain
}

/**
 * Reads `JIRA_DOMAIN`.
 * @returns The checked hostname.
 * @throws {Error} A tagged config-missing error when it is not set, or a plain
 *   `Error` when it is not a bare hostname.
 */
export const resolveJiraDomain = (): string => {
  const raw = process.env.JIRA_DOMAIN
  if (!raw || !raw.trim()) throw configNotConfiguredError('JIRA_DOMAIN', CAPABILITY)
  return validateJiraDomain(raw)
}

/**
 * The site URL issue links are built on: `https://<JIRA_DOMAIN>`.
 * @returns The site URL, without a trailing slash.
 * @throws {Error} When `JIRA_DOMAIN` is missing or malformed.
 */
export const jiraSiteUrl = (): string => `https://${resolveJiraDomain()}`

/**
 * Resolves the REST API base URL: `JIRA_BASE_URL` when set, otherwise
 * `https://<JIRA_DOMAIN>/rest/api/3`. Refuses a plain-http URL off localhost
 * (the token would cross the network in the clear), and a URL carrying
 * credentials, a query or a fragment.
 * @param domain - The checked `JIRA_DOMAIN`.
 * @returns The base URL, without a trailing slash.
 * @throws {Error} When `JIRA_BASE_URL` is malformed.
 */
export const resolveJiraBaseUrl = (domain: string): string => {
  const configured = process.env.JIRA_BASE_URL?.trim()
  if (!configured) return `https://${domain}${JIRA_API_PATH}`
  let url: URL
  try {
    url = new URL(configured)
  } catch (error) {
    throw new Error(
      `JIRA_BASE_URL must be the full REST API base URL (e.g. https://${domain}${JIRA_API_PATH}).`,
      { cause: error },
    )
  }
  const local = LOCAL_HOSTS.includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(
      'JIRA_BASE_URL must use https (plain http is allowed only on localhost), so the ' +
        'API token is never sent unencrypted.',
    )
  }
  if (url.username || url.password) {
    throw new Error(
      'JIRA_BASE_URL must not carry credentials — set JIRA_EMAIL and JIRA_API_TOKEN instead.',
    )
  }
  if (url.search || url.hash || configured.includes('#') || configured.includes('?')) {
    throw new Error('JIRA_BASE_URL must not carry a query or a fragment.')
  }
  return configured.replace(/\/+$/, '')
}

/**
 * Builds the `Authorization` header. An API token is sent with `JIRA_EMAIL`
 * as HTTP Basic auth (`base64(email:token)`), as Jira Cloud requires; a token
 * given as `Bearer <token>` (an OAuth 2.0 access token) is sent as a Bearer
 * token and `JIRA_EMAIL` is not used.
 * @param token - The configured `JIRA_API_TOKEN`.
 * @param email - The configured `JIRA_EMAIL`.
 * @returns The header value.
 * @throws {Error} A tagged config-missing error when Basic auth needs
 *   `JIRA_EMAIL` and it is not set, or a plain `Error` when a value is malformed.
 */
export const jiraAuthorization = (token: string, email: string | undefined): string => {
  const trimmed = token.trim()
  const bearer = /^bearer(?:\s+|$)/i.exec(trimmed)
  const value = bearer ? trimmed.slice(bearer[0].length) : trimmed
  if (value === '' || /\s/.test(value)) {
    throw new Error(
      'JIRA_API_TOKEN must be a single token: an Atlassian API token, or "Bearer <token>" ' +
        'for an OAuth 2.0 access token — it contains whitespace or is empty.',
    )
  }
  if (bearer) return `Bearer ${value}`
  if (!email || !email.trim()) throw configNotConfiguredError('JIRA_EMAIL', CAPABILITY)
  const account = email.trim()
  if (/[\s:]/.test(account) || !account.includes('@')) {
    throw new Error(
      'JIRA_EMAIL must be the email address of the Atlassian account that owns ' +
        'JIRA_API_TOKEN (no spaces or colons).',
    )
  }
  return `Basic ${Buffer.from(`${account}:${value}`, 'utf8').toString('base64')}`
}

/**
 * Reads and checks the whole configuration for one request.
 * @returns The base URL, site URL and `Authorization` header.
 * @throws {Error} A tagged config-missing error naming the first missing
 *   secret (`JIRA_DOMAIN`, `JIRA_API_TOKEN`, then `JIRA_EMAIL`), or a plain
 *   `Error` when a value is malformed.
 */
export const resolveJiraConfig = (): JiraConfig => {
  const domain = resolveJiraDomain()
  const token = process.env.JIRA_API_TOKEN
  if (!token || !token.trim()) throw configNotConfiguredError('JIRA_API_TOKEN', CAPABILITY)
  const authorization = jiraAuthorization(token, process.env.JIRA_EMAIL)
  return { baseUrl: resolveJiraBaseUrl(domain), siteUrl: `https://${domain}`, authorization }
}
