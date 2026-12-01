/**
 * SendGrid mail client configuration.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'
import sgMail from '@sendgrid/mail'

/**
 * Whether the API key / base URL have already been applied to the shared
 * `@sendgrid/mail` singleton, so each is configured exactly once (on the first
 * send that sees it present) rather than on every send.
 */
let apiKeyConfigured = false
let baseUrlConfigured = false
let redirectsDisabled = false

/**
 * Returns the SendGrid mail client, applying configuration from the environment
 * on FIRST USE and memoizing each setting thereafter.
 *
 * Configuration is deferred to the first send — NOT module load — so an app that
 * resolves `SENDGRID_API_KEY` (and the optional `SENDGRID_BASE_URL`) into
 * `process.env` AFTER this module is imported (late secrets resolution via a
 * secrets bond) is honored: the value present at send time is the one applied.
 * Reading the key at import time instead froze an empty/stale key and every
 * request went out unauthenticated — an opaque SendGrid 401. Each env var is
 * applied once, the first time it is seen set, so whichever arrives late is
 * still picked up.
 *
 * @returns The configured `@sendgrid/mail` client.
 */
export const getClient = (): typeof sgMail => {
  const apiKey = process.env.SENDGRID_API_KEY
  if (apiKey && !apiKeyConfigured) {
    sgMail.setApiKey(apiKey)
    apiKeyConfigured = true
    // The SDK restores its default host when it applies a key.
    baseUrlConfigured = false
  }

  // Optional base URL override for proxying through a credential broker or a
  // self-hosted / SendGrid-compatible endpoint. `@sendgrid/mail` delegates HTTP
  // to an underlying client (`sgMail.client`) whose `setDefaultRequest(key, value)`
  // merges defaults into every outgoing request. When `SENDGRID_BASE_URL` is unset
  // the client keeps its built-in default base URL, so behaviour is unchanged.
  const baseUrl = process.env.SENDGRID_BASE_URL
  if (!redirectsDisabled || (baseUrl && !baseUrlConfigured)) {
    const client = 'client' in sgMail ? sgMail.client : undefined
    if (
      !client ||
      typeof client !== 'object' ||
      !('setDefaultRequest' in client) ||
      typeof client.setDefaultRequest !== 'function'
    ) {
      throw new Error('SendGrid client cannot configure request defaults')
    }
    // A redirect must never forward the message body to another destination.
    if (!redirectsDisabled) {
      client.setDefaultRequest('maxRedirects', 0)
      redirectsDisabled = true
    }
    if (baseUrl && !baseUrlConfigured) {
      client.setDefaultRequest('baseUrl', baseUrl)
      baseUrlConfigured = true
    }
  }

  return sgMail
}
