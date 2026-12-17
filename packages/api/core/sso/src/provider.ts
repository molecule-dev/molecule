/**
 * Enterprise SSO bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-sso-workos`) export a `provider`; the
 * application bonds it with `setProvider()` at startup, starts sign-ins with
 * `getAuthorizationUrl()` and finishes them with `exchangeCode()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type { SsoAuthorizationUrlParams, SsoExchangeResult, SsoProvider } from './types.js'

/** The bond category SSO providers are registered under. */
export const BOND_TYPE = 'sso'
expectBond(BOND_TYPE)

/**
 * Registers an SSO provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The SSO provider implementation to bond.
 */
export const setProvider = (provider: SsoProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded SSO provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or `getAuthorizationUrl()` / `exchangeCode()`) on
 * paths that must sign users in.
 *
 * @returns The bonded SSO provider, or `undefined`.
 */
export const getProvider = (): SsoProvider | undefined => {
  return bondGet<SsoProvider>(BOND_TYPE)
}

/**
 * Checks whether an SSO provider is currently bonded.
 *
 * @returns `true` if an SSO provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded SSO provider, throwing if none is bonded.
 *
 * @returns The bonded SSO provider.
 * @throws {Error} If no SSO provider has been bonded.
 */
export const requireProvider = (): SsoProvider => {
  return bondRequire<SsoProvider>(BOND_TYPE)
}

/**
 * Whether a value is a string with at least one non-whitespace character.
 * @param value - The value to check.
 * @returns `true` for a non-blank string.
 */
const isNonBlank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== ''

/**
 * Builds the URL that starts an SSO sign-in at the user's identity provider,
 * using the bonded provider. Redirect the browser to it (HTTP 302).
 *
 * @param params - The callback URL, the CSRF `state` you stored in the
 *   session, and at least one routing selector (`organizationId`,
 *   `connectionId` or `domain`).
 * @returns The absolute authorization URL.
 * @throws {TypeError} If `state` or `redirectUri` is empty — an empty `state`
 *   would remove the flow's CSRF protection.
 * @throws {Error} If no SSO provider has been bonded, or the provider rejects
 *   the parameters (e.g. no routing selector, client ID not configured).
 */
export const getAuthorizationUrl = (params: SsoAuthorizationUrlParams): string => {
  if (!isNonBlank(params.state)) {
    throw new TypeError(
      'getAuthorizationUrl() needs a non-empty `state`: generate one per sign-in ' +
        "(randomBytes(32).toString('hex')), store it in the session, and compare it " +
        'with the `state` query parameter of the callback.',
    )
  }
  if (!isNonBlank(params.redirectUri)) {
    throw new TypeError(
      'getAuthorizationUrl() needs `redirectUri`: the absolute URL of your SSO callback ' +
        'route, allowed in the dashboard of the SSO provider.',
    )
  }
  return requireProvider().getAuthorizationUrl(params)
}

/**
 * Exchanges the `code` query parameter of an SSO callback for the user's
 * profile, using the bonded provider. Call it only after the callback's
 * `state` matched the stored one, and check `profile.organizationId` before
 * creating a session.
 *
 * @param params - The callback's `code` (and optionally the `redirectUri` the
 *   flow started with, for providers that require it).
 * @param params.code - The `code` query parameter of the SSO callback.
 * @param params.redirectUri - The `redirectUri` the flow was started with.
 * @returns The user's normalized profile and the provider's access token.
 * @throws {TypeError} If `code` is empty — the callback carried no code (the
 *   identity provider sent `error` instead, or the URL was opened directly).
 * @throws {Error} If no SSO provider has been bonded, or the provider rejected
 *   the code or could not be reached.
 */
export const exchangeCode = async (params: {
  code: string
  redirectUri?: string
}): Promise<SsoExchangeResult> => {
  if (!isNonBlank(params.code)) {
    throw new TypeError(
      'exchangeCode() needs the `code` query parameter of the SSO callback. When the ' +
        'callback has `error` instead of `code`, the sign-in was cancelled or refused — ' +
        'send the user back to the sign-in page instead of calling exchangeCode().',
    )
  }
  return requireProvider().exchangeCode(params)
}
