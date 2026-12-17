/**
 * Type definitions for the Firebase Auth external-auth bond.
 *
 * @module
 */

/**
 * Connection settings for the Firebase Auth integration.
 *
 * Every field is optional — anything not set explicitly via
 * {@link configureFirebase} falls back to its environment variable, read
 * lazily on each call (never at module load):
 *
 * - `projectId`: `FIREBASE_PROJECT_ID`
 * - `webApiKey`: `FIREBASE_WEB_API_KEY`
 * - `jwksUrl`: `FIREBASE_JWKS_URL`
 * - `baseUrl`: `FIREBASE_AUTH_BASE_URL`
 */
export interface FirebaseSettings {
  /**
   * The Firebase project ID (the `projectId` of the app's `firebaseConfig`).
   * A PUBLIC value. ID tokens are accepted only when their `aud` and `iss`
   * claims name this project.
   */
  projectId?: string

  /**
   * The Firebase Web API key (the `apiKey` of the app's `firebaseConfig`).
   * When set, every verified token is also checked against Identity Toolkit,
   * which rejects disabled, deleted and revoked accounts.
   */
  webApiKey?: string

  /**
   * Where Google's public signing keys are fetched from: a JWK Set or an
   * X.509 certificate map. Defaults to {@link FIREBASE_DEFAULT_JWKS_URL}.
   */
  jwksUrl?: string

  /**
   * The Identity Toolkit REST base URL. Defaults to
   * {@link FIREBASE_AUTH_DEFAULT_BASE_URL}.
   */
  baseUrl?: string
}

/**
 * The claims of a Firebase ID token whose signature, issuer, audience,
 * subject and timestamps have all been verified.
 *
 * Only the claims this bond validates are typed. Every other claim Firebase
 * or the app adds (`name`, `picture`, `phone_number`, `firebase`, custom
 * claims set with the Admin SDK) is present as `unknown` — narrow it before
 * use.
 */
export interface FirebaseIdTokenClaims {
  /** Issuer: `https://securetoken.google.com/<projectId>`. */
  iss: string

  /** Audience: the Firebase project ID. */
  aud: string

  /** Subject: the Firebase UID (1 to 128 characters). */
  sub: string

  /** Expiry, in seconds since the Unix epoch. */
  exp: number

  /** Issued-at time, in seconds since the Unix epoch. */
  iat: number

  /** When the user last signed in, in seconds since the Unix epoch. */
  auth_time: number

  /** The user's email address, when the account has one. */
  email?: string

  /** Whether Firebase has verified that the user owns `email`. */
  email_verified?: boolean

  /** Any other claim on the token, including custom claims. */
  [claim: string]: unknown
}

/**
 * A Firebase account as reported by Identity Toolkit's `accounts:lookup`.
 */
export interface FirebaseAccount {
  /** The Firebase UID (`localId`). */
  userId: string

  /** The account's current email address, when it has one. */
  email?: string

  /** Whether Firebase has verified that the user owns `email`. */
  emailVerified: boolean

  /** Whether the account is disabled in the Firebase console. */
  disabled: boolean

  /**
   * Seconds since the Unix epoch before which every token is revoked
   * (`validSince`). A token whose `auth_time` is earlier was issued before a
   * password change or an explicit refresh-token revocation.
   */
  tokensValidAfter?: number
}

/**
 * The result of {@link verifyFirebaseIdToken}: the verified identity plus the
 * token's claims.
 */
export interface FirebaseVerifiedToken {
  /** The Firebase UID. Key server-side records on it. */
  userId: string

  /**
   * The user's email address: the account's current one when the Identity
   * Toolkit lookup ran, otherwise the token's `email` claim.
   */
  email?: string

  /**
   * Whether Firebase has verified that the user owns `email`. An unverified
   * email proves nothing about who the user is: anyone can sign up with
   * someone else's address.
   */
  emailVerified: boolean

  /** The token's verified claims. */
  claims: FirebaseIdTokenClaims

  /**
   * The account record, present only when `FIREBASE_WEB_API_KEY` is set and
   * the Identity Toolkit lookup ran.
   */
  account?: FirebaseAccount
}

/**
 * The error body Google returns from a failed Identity Toolkit or key
 * endpoint call (`{ error: { code, message, status } }`).
 */
export interface FirebaseErrorBody {
  /** The HTTP status echoed in the body, when present. */
  code?: number

  /**
   * The error message. Identity Toolkit puts its machine-readable code here
   * (`INVALID_ID_TOKEN`, `USER_NOT_FOUND`, ...).
   */
  message?: string

  /** The canonical status (`INVALID_ARGUMENT`, `PERMISSION_DENIED`, ...). */
  status?: string

  /** The reason from the error details (`API_KEY_INVALID`, ...). */
  reason?: string
}

/**
 * A failed call to a Firebase Auth endpoint: Google's signing-key endpoint or
 * Identity Toolkit answered with a non-2xx status, or with a 2xx body this
 * bond cannot use.
 *
 * `status` is the HTTP status, `code` is Google's machine-readable error code
 * when the body carried one, and `body` is the parsed error body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the status describes
 * OUR request to Google (a 400 is a bad API key, a 403 a key restriction), not
 * the caller's request to the app, so the API middleware must fall through to
 * its generic 500 rather than echo it.
 */
export class FirebaseAuthApiError extends Error {
  /** HTTP status of the response. */
  readonly status: number

  /** Google's error code from the body, when present. */
  readonly code: string | undefined

  /** The parsed error body, when the response was a JSON error. */
  readonly body: FirebaseErrorBody | undefined

  /**
   * Builds the error from a failed Firebase Auth response.
   *
   * @param operation - What the bond was doing (`'jwks'` or `'lookup'`).
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON error.
   * @param detail - What went wrong, used when the body carries no message.
   */
  constructor(
    operation: string,
    status: number,
    body: FirebaseErrorBody | undefined,
    detail: string,
  ) {
    // Identity Toolkit's own codes are the whole message, or its prefix before
    // " : " (`TOO_MANY_ATTEMPTS_TRY_LATER : ...`). Prose such as "API key not
    // valid." is not a code, so the detail reason or canonical status is used.
    const messageCode = /^([A-Z][A-Z0-9_]+)(?: : |$)/.exec(body?.message ?? '')?.[1]
    const code = messageCode ?? body?.reason ?? body?.status
    super(
      `Firebase Auth API error ${status}${code ? ` (${code})` : ''} during ${operation}: ` +
        (body?.message ?? detail),
    )
    this.name = 'FirebaseAuthApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}
