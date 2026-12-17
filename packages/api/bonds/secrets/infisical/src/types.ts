/**
 * Public types for the Infisical secrets provider.
 *
 * @module
 */

/**
 * Options for `createInfisicalProvider()`. Every field is optional: an unset
 * field is read from its `INFISICAL_*` environment variable on EACH call (never
 * captured at import or creation time), so values resolved into `process.env`
 * after this module loads are honored.
 *
 * Authentication is chosen per call, in this order: an explicit `token` option;
 * then Universal Auth when a client ID AND client secret resolve (option, else
 * `INFISICAL_CLIENT_ID` / `INFISICAL_CLIENT_SECRET`); then the `INFISICAL_TOKEN`
 * environment variable.
 */
export interface InfisicalProviderOptions {
  /**
   * Infisical project ID (the API's `workspaceId`).
   * Defaults to `INFISICAL_PROJECT_ID`.
   */
  projectId?: string

  /**
   * Environment slug to read and write (`dev`, `staging`, `prod`, or a custom slug).
   * Defaults to `INFISICAL_ENVIRONMENT`.
   */
  environment?: string

  /**
   * Folder inside the environment, starting with `/`.
   * @default '/'
   */
  secretPath?: string

  /**
   * Machine identity Universal Auth client ID.
   * Defaults to `INFISICAL_CLIENT_ID`.
   */
  clientId?: string

  /**
   * Machine identity Universal Auth client secret.
   * Defaults to `INFISICAL_CLIENT_SECRET`.
   */
  clientSecret?: string

  /**
   * An access token sent as `Authorization: Bearer <token>` instead of logging in
   * with Universal Auth. Defaults to `INFISICAL_TOKEN`, which is used only when no
   * client ID + secret pair resolves. A token is never renewed by this provider.
   */
  token?: string

  /**
   * API base URL. Defaults to `INFISICAL_BASE_URL`, then `INFISICAL_DEFAULT_BASE_URL`.
   * A bare origin gets `/api` appended.
   */
  baseUrl?: string

  /**
   * How long a fetched secret set is reused, in milliseconds. Writes and access
   * denials clear it.
   * @default 60000
   */
  cacheTtl?: number

  /**
   * Whether secrets imported into the environment are served alongside its own.
   * The environment's own secrets override imports; among imports, the
   * bottom-most import in the dashboard wins.
   * @default true
   */
  includeImports?: boolean

  /**
   * Whether Infisical expands `${…}` secret references in values before returning them.
   * @default true
   */
  expandSecretReferences?: boolean

  /**
   * When reading from Infisical fails (missing configuration, network or service
   * error), whether `get`/`getMany` return the `process.env` value instead.
   *
   * - `true` (**default**) — return the `process.env` value. Resilient, but the
   *   value may be STALE or WRONG relative to Infisical. The fallback is always
   *   logged at `error` severity, never silent.
   * - `false` — RE-THROW the error so callers get a hard failure instead of a
   *   possibly-wrong secret.
   *
   * When unset here, read from `INFISICAL_FALLBACK_TO_ENV` on each call
   * (`false`/`0`/`no`/`off` disable it). A 401 or 403 from Infisical disables the
   * fallback until Infisical authorizes a request again.
   */
  fallbackToEnv?: boolean
}

/**
 * The JSON error body Infisical returns with a non-2xx response.
 */
export interface InfisicalErrorBody {
  /** HTTP status repeated in the body. */
  statusCode: number | undefined
  /** Human-readable reason (validation issues are joined with `; `). */
  message: string | undefined
  /** Error name, such as `NotFound`, `Unauthorized` or `PermissionDenied`. */
  error: string | undefined
  /** Infisical's request ID — quote it to Infisical support. */
  reqId: string | undefined
}
