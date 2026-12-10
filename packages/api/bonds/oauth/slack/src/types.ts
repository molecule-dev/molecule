/**
 * Slack OAuth types for molecule.dev.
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
       * The Slack OAuth client ID.
       *
       * @see https://api.slack.com/authentication/sign-in-with-slack
       */
      OAUTH_SLACK_CLIENT_ID?: string

      /**
       * The Slack OAuth client secret.
       *
       * @see https://api.slack.com/authentication/sign-in-with-slack
       */
      OAUTH_SLACK_CLIENT_SECRET?: string

      /**
       * The app origin for OAuth redirect.
       */
      APP_ORIGIN?: string

      /**
       * Override for the Slack OpenID Connect authorization endpoint.
       * Defaults to `https://slack.com/openid/connect/authorize`.
       */
      OAUTH_SLACK_AUTHORIZE_URL?: string

      /**
       * Override for the Slack OpenID Connect token endpoint.
       * Defaults to `https://slack.com/api/openid.connect.token`.
       */
      OAUTH_SLACK_TOKEN_URL?: string

      /**
       * Override for the Slack OpenID Connect userInfo endpoint.
       * Defaults to `https://slack.com/api/openid.connect.userInfo`.
       */
      OAUTH_SLACK_USER_URL?: string
    }
  }
}
