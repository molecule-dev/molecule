/**
 * Type definitions for the short-links core interface.
 *
 * @module
 */

/**
 * A short link: a short `code` that redirects to `targetUrl`.
 */
export interface ShortLink {
  /** Unique identifier (UUID string). */
  id: string

  /**
   * The short code in the public URL (`https://sho.rt/<code>`). Matches
   * `SHORT_LINK_CODE_PATTERN` and is case-sensitive.
   */
  code: string

  /**
   * The absolute `http:` / `https:` URL the code redirects to, stored in its
   * normalized (`URL#href`) form. Redirect to exactly this value.
   */
  targetUrl: string

  /** Optional human-readable title. */
  title?: string

  /** The id of the user that created the link, when one was given. */
  createdBy?: string

  /** How many times `resolve()` has followed this link. */
  clicks: number

  /** ISO 8601 expiry time, or `null` when the link never expires. */
  expiresAt?: string | null

  /** `false` once `deactivate()` has been called; inactive links never resolve. */
  active: boolean

  /** Caller-defined JSON metadata (campaign, channel, …). */
  metadata?: Record<string, unknown>

  /** ISO 8601 creation time. */
  createdAt: string

  /** ISO 8601 time of the last change (a deactivation or a counted click). */
  updatedAt: string
}

/**
 * Input for creating a short link.
 */
export interface CreateShortLinkInput {
  /**
   * The absolute URL to redirect to. Only `http:` and `https:` URLs are
   * accepted — `javascript:`, `data:`, `file:`, `vbscript:` and every other
   * scheme are rejected, as are control characters, whitespace and embedded
   * URL userinfo credentials.
   */
  targetUrl: string

  /**
   * A custom short code (`/^[A-Za-z0-9_-]{3,64}$/`, not a reserved route word
   * such as `api` or `admin`). Omit it to get a cryptographically random code.
   */
  code?: string

  /** Optional human-readable title. */
  title?: string

  /** The id of the user creating the link — pass it so `list()` can scope by owner. */
  createdBy?: string

  /** When the link stops resolving. Must be in the future; `null` / omitted = never. */
  expiresAt?: Date | string | null

  /** Caller-defined JSON metadata (a plain object). */
  metadata?: Record<string, unknown>
}

/**
 * Request details recorded with a counted click. Every field is optional and
 * untrusted (it comes from request headers); bonds sanitize before storing.
 */
export interface ShortLinkClickInput {
  /** The `Referer` header of the request that followed the link. */
  referrer?: string

  /** The `User-Agent` header of the request that followed the link. */
  userAgent?: string

  /** ISO 3166-1 alpha-2 country code of the visitor (e.g. from a geo-IP lookup). */
  country?: string
}

/**
 * One recorded click on a short link.
 */
export interface ShortLinkClick {
  /** Unique identifier (UUID string). */
  id: string

  /** The `id` of the clicked `ShortLink`. */
  linkId: string

  /** Sanitized `Referer` header. */
  referrer?: string

  /** Sanitized `User-Agent` header. */
  userAgent?: string

  /** Upper-case ISO 3166-1 alpha-2 country code. */
  country?: string

  /** ISO 8601 click time. */
  createdAt: string
}

/**
 * Options for listing short links.
 */
export interface ListShortLinksOptions {
  /**
   * Only return links created by this user. Omit the key to list every link;
   * passing the key with an `undefined` value throws, so an unauthenticated
   * request can never widen a per-user list to all links.
   */
  createdBy?: string

  /** Page size. */
  limit?: number

  /** Number of links to skip. */
  offset?: number
}

/**
 * Short-links provider interface. Every bond implements it.
 */
export interface ShortLinksProvider {
  /** Provider name (e.g. `'database'`). */
  readonly name: string

  /**
   * Creates a short link.
   *
   * @param input - The target URL plus optional custom code, title, owner, expiry and metadata.
   * @returns The created link.
   * @throws {ShortLinkError} `invalid_target_url`, `invalid_code`, `reserved_code`,
   *   `invalid_input` (400) or `code_taken` (409).
   */
  create(input: CreateShortLinkInput): Promise<ShortLink>

  /**
   * Resolves a code for a redirect: returns the link and atomically increments
   * its `clicks` (recording `click` when the bond logs clicks), or returns
   * `null` — without counting — when the code is unknown, malformed, inactive
   * or expired.
   *
   * @param code - The short code from the request path.
   * @param click - Optional request details to record with the click.
   * @returns The link with its updated click count, or `null`.
   */
  resolve(code: string, click?: ShortLinkClickInput): Promise<ShortLink | null>

  /**
   * Reads a link by code without counting a click. Unlike `resolve()`, it
   * returns inactive and expired links too.
   *
   * @param code - The short code.
   * @returns The link, or `null` when no link has this code.
   */
  getByCode(code: string): Promise<ShortLink | null>

  /**
   * Lists links, newest first.
   *
   * @param options - Optional owner filter and pagination.
   * @returns The matching links.
   * @throws {ShortLinkError} `invalid_input` (400) when `createdBy` is passed as `undefined`.
   */
  list(options?: ListShortLinksOptions): Promise<ShortLink[]>

  /**
   * Deactivates a link so it no longer resolves (its stats are kept).
   *
   * @param code - The short code.
   * @throws {ShortLinkError} `not_found` (404) when no link has this code.
   */
  deactivate(code: string): Promise<void>

  /**
   * Permanently deletes a link and its recorded clicks.
   *
   * @param code - The short code.
   * @throws {ShortLinkError} `not_found` (404) when no link has this code.
   */
  delete(code: string): Promise<void>
}

/**
 * Machine-readable short-link error codes.
 */
export type ShortLinkErrorCode =
  | 'invalid_target_url'
  | 'invalid_code'
  | 'reserved_code'
  | 'invalid_input'
  | 'code_taken'
  | 'not_found'
