/**
 * Facebook OAuth types for molecule.dev.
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
       * The Facebook App ID (OAuth client ID).
       *
       * @see https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow
       */
      OAUTH_FACEBOOK_CLIENT_ID?: string

      /**
       * The Facebook App Secret (OAuth client secret).
       *
       * @see https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow
       */
      OAUTH_FACEBOOK_CLIENT_SECRET?: string

      /**
       * The app origin for OAuth redirect.
       */
      APP_ORIGIN?: string

      /**
       * Override for the Facebook authorization dialog endpoint.
       * Defaults to `https://www.facebook.com/dialog/oauth`.
       */
      OAUTH_FACEBOOK_AUTHORIZE_URL?: string

      /**
       * Override for the Facebook access-token endpoint.
       * Defaults to `https://graph.facebook.com/oauth/access_token`.
       */
      OAUTH_FACEBOOK_TOKEN_URL?: string

      /**
       * Override for the Facebook Graph user profile endpoint.
       * Defaults to `https://graph.facebook.com/me?fields=id,name,email,picture.type(large)`.
       */
      OAUTH_FACEBOOK_USER_URL?: string
    }
  }
}
