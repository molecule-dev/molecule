/**
 * Discord OAuth types for molecule.dev.
 *
 * @module
 */

export type {
  OAuthAuthorizeUrlBuilder,
  OAuthAuthorizeUrlParams,
  OAuthUserProps,
  OAuthVerifier,
} from '@molecule/api-oauth'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace NodeJS {
    /**
     * Process Env interface.
     */
    export interface ProcessEnv {
      /**
       * The Discord OAuth client ID.
       *
       * @see https://discord.com/developers/docs/topics/oauth2
       */
      OAUTH_DISCORD_CLIENT_ID?: string

      /**
       * The Discord OAuth client secret.
       *
       * @see https://discord.com/developers/docs/topics/oauth2
       */
      OAUTH_DISCORD_CLIENT_SECRET?: string

      /**
       * The app origin for OAuth redirect.
       */
      APP_ORIGIN?: string

      /**
       * Override for the Discord authorization endpoint (OAuth initiation).
       * Defaults to `https://discord.com/oauth2/authorize`.
       */
      OAUTH_DISCORD_AUTHORIZE_URL?: string

      /**
       * Override for the Discord access-token endpoint.
       * Defaults to `https://discord.com/api/oauth2/token`.
       */
      OAUTH_DISCORD_TOKEN_URL?: string

      /**
       * Override for the Discord user-info endpoint.
       * Defaults to `https://discord.com/api/users/@me`.
       */
      OAUTH_DISCORD_USER_URL?: string
    }
  }
}
