/**
 * LinkedIn OAuth types for molecule.dev.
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
       * The LinkedIn OAuth client ID.
       *
       * @see https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2
       */
      OAUTH_LINKEDIN_CLIENT_ID?: string

      /**
       * The LinkedIn OAuth client secret.
       *
       * @see https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2
       */
      OAUTH_LINKEDIN_CLIENT_SECRET?: string

      /**
       * The app origin for OAuth redirect.
       */
      APP_ORIGIN?: string

      /**
       * Override for the LinkedIn authorization endpoint.
       * Defaults to `https://www.linkedin.com/oauth/v2/authorization`.
       */
      OAUTH_LINKEDIN_AUTHORIZE_URL?: string

      /**
       * Override for the LinkedIn access-token endpoint.
       * Defaults to `https://www.linkedin.com/oauth/v2/accessToken`.
       */
      OAUTH_LINKEDIN_TOKEN_URL?: string

      /**
       * Override for the LinkedIn OpenID Connect userinfo endpoint.
       * Defaults to `https://api.linkedin.com/v2/userinfo`.
       */
      OAUTH_LINKEDIN_USER_URL?: string
    }
  }
}
