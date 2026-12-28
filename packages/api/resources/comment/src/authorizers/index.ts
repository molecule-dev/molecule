/**
 * Comment parent-resource access policies and authorizers.
 *
 * Comment ownership and moderation are enforced in the service layer: only the
 * comment author can update their comment, and either the comment author or a
 * parent-resource moderator authorized via {@link registerResourceAccessPolicy}
 * (`action: 'moderate'`) can delete a comment (including guest comments).
 *
 * For polymorphic attachment reads and creates (`/:resourceType/:resourceId/comments`,
 * `/comments/:commentId`, `/comments/:commentId/replies`), sibling resource packages
 * (such as `@molecule/api-resource-article`) and app code can register a parent-resource
 * access policy via {@link registerResourceAccessPolicy}. When a policy is registered for
 * a resource type (or `'*'`), every read and create checks it before serving or inserting
 * comments, and `createComment` runs the check and insert inside a single database
 * transaction when the bonded pool supports transactions.
 *
 * @module
 */

import { findById, findOne, getActiveTransaction, hasStore } from '@molecule/api-database'

import { runOptionalStep } from '../optional-query.js'

/**
 * The kind of comment operation requesting access to the parent resource.
 */
export type CommentResourceAction = 'read' | 'create' | 'moderate'

/**
 * Context passed to a registered parent-resource access policy.
 */
export interface CommentResourceAccessContext {
  /** The polymorphic parent resource type (e.g. `'article'`, `'post'`, `'project'`). */
  resourceType: string
  /** The polymorphic parent resource identifier. */
  resourceId: string
  /**
   * Whether the caller is reading comments (`'read'`), posting a new comment (`'create'`),
   * or moderating/deleting another user's or guest's comment (`'moderate'`).
   */
  action: CommentResourceAction
  /** The signed-in user ID, or `null`/`undefined` for anonymous callers. */
  viewerId?: string | null
}

/**
 * Resolver mapping a caller-supplied resource identifier (such as a mutable
 * article slug) to its canonical immutable identifier (such as an article UUID).
 * Returning `null` or `undefined` indicates that the referenced resource does not exist.
 */
export type CommentResourceIdResolver = (context: {
  resourceType: string
  resourceId: string
}) => string | null | undefined | Promise<string | null | undefined>

/**
 * Predicate deciding whether a viewer may read, create, or moderate comments on a parent resource.
 */
export type CommentResourceAccessCheck = ((
  context: CommentResourceAccessContext,
) => boolean | Promise<boolean>) & {
  /**
   * Optional canonical resource ID resolver paired with this policy so mutable aliases
   * (such as article slugs) resolve to immutable IDs before storing or querying comments.
   */
  resolveResourceId?: CommentResourceIdResolver
}

/**
 * Optional configuration when registering a parent-resource access policy.
 */
export interface RegisterResourceAccessPolicyOptions {
  /**
   * Optional canonical resource ID resolver for this resource type.
   * Pass `null` to explicitly clear an existing resolver; omit to preserve any
   * already-registered canonical ID resolver.
   */
  resolveResourceId?: CommentResourceIdResolver | null
  /**
   * Optional canonical resource type to normalize `resourceType` to (for example
   * registering `'articles'` with `canonicalResourceType: 'article'`).
   */
  canonicalResourceType?: string
}

/**
 * Resolved canonical resource identity `(resourceType, resourceId)` used atomically
 * across authorization and subsequent storage reads/writes.
 */
export interface CanonicalCommentTarget {
  /** Canonical resource type (after alias normalization, e.g. `'articles'` -> `'article'`). */
  resourceType: string
  /** Canonical immutable resource identifier (e.g. article UUID). */
  resourceId: string
}

/**
 * Thrown by `createComment` when a registered parent-resource access policy denies access
 * or a canonical resource ID resolver reports that the target resource does not exist.
 * Handlers translate this to HTTP `404` so private or missing parents are not distinguished.
 */
export class CommentResourceAccessError extends Error {
  /** HTTP status code to return for a denied or missing parent resource. */
  readonly statusCode = 404
  /** Stable i18n error key matching `@molecule/api-resource`. */
  readonly errorKey = 'resource.error.notFound'
  /** The parent resource type that was denied. */
  readonly resourceType: string
  /** The parent resource identifier that was denied. */
  readonly resourceId: string

  /**
   * Creates an access-denied error for a comment's parent resource.
   *
   * @param resourceType - The parent resource type.
   * @param resourceId - The parent resource identifier.
   */
  constructor(resourceType: string, resourceId: string) {
    super(`Resource not accessible for comments: ${resourceType}/${resourceId}`)
    this.name = 'CommentResourceAccessError'
    this.resourceType = resourceType
    this.resourceId = resourceId
  }
}

/**
 * Thrown by `createComment` when `parentId` does not exist or belongs to a different
 * `(resourceType, resourceId)` than the reply being created.
 * Uses a uniform `400` status and message for both missing and cross-resource parents so
 * callers cannot probe whether a comment exists on another resource.
 */
export class CommentParentError extends Error {
  /** HTTP status code to return for a missing or cross-resource parent comment. */
  readonly statusCode = 400
  /** Stable i18n error key. */
  readonly errorKey = 'comment.error.invalidParent'
  /** The requested parent comment ID. */
  readonly parentId: string
  /** The target resource type of the reply. */
  readonly resourceType: string
  /** The canonical target resource ID of the reply. */
  readonly resourceId: string

  /**
   * Creates an invalid-parent error for a threaded reply.
   *
   * @param parentId - The requested parent comment ID.
   * @param resourceType - The reply's resource type.
   * @param resourceId - The reply's canonical resource ID.
   */
  constructor(parentId: string, resourceType: string, resourceId: string) {
    super('Parent comment not found for this resource')
    this.name = 'CommentParentError'
    this.parentId = parentId
    this.resourceType = resourceType
    this.resourceId = resourceId
  }
}

const POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')
const ID_RESOLVERS_KEY = Symbol.for('@molecule/api-resource/id-resolvers')
const ID_RESOLVER_OPTOUTS_KEY = Symbol.for('@molecule/api-resource/id-resolver-opt-outs')
const TYPE_ALIASES_KEY = Symbol.for('@molecule/api-resource/type-aliases')
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const ARTICLE_TYPES = new Set(['article', 'articles'])

interface BuiltinArticleRow {
  id: string
  authorId?: string
  status?: string
}

/**
 * Cold-start fallback lookup against the `articles` table when no access policy has been
 * registered yet (`policies.size === 0`). Protects unpublished article drafts and normalizes
 * `'article'`/`'articles'` slugs to immutable `('article', uuid)` even when comment portable
 * handlers are invoked before any article router or handler has been created.
 */
async function lookupBuiltinArticle(
  resourceId: string,
): Promise<{ tablePresent: false } | { tablePresent: true; row: BuiltinArticleRow | null }> {
  if (!hasStore()) return { tablePresent: false }

  if (UUID_RE.test(resourceId)) {
    const byId = await runOptionalStep('articles', () =>
      findById<BuiltinArticleRow>('articles', resourceId),
    )
    if (!byId.ok) return { tablePresent: false }
    if (byId.value) return { tablePresent: true, row: byId.value }
  }

  const bySlug = await runOptionalStep(
    'articles',
    () =>
      findOne<BuiltinArticleRow>('articles', [{ field: 'slug', operator: '=', value: resourceId }]),
    'slug',
  )
  if (!bySlug.ok) {
    return bySlug.reason === 'missing_table'
      ? { tablePresent: false }
      : { tablePresent: true, row: null }
  }
  return { tablePresent: true, row: bySlug.value }
}

/** Evaluates built-in article draft visibility and publication rules for a loaded article row. */
function evaluateBuiltinArticleRow(
  row: BuiltinArticleRow | null,
  action: CommentResourceAction,
  viewerId?: string | null,
): boolean {
  if (!row) return false
  if (action === 'create') {
    return row.status !== 'draft'
  }
  if (action === 'moderate') {
    return Boolean(viewerId) && row.authorId === viewerId
  }
  return row.status !== 'draft' || (Boolean(viewerId) && row.authorId === viewerId)
}

/**
 * Process-wide map of parent-resource access policies shared across resource
 * packages via `Symbol.for('@molecule/api-resource/access-policies')`, so
 * sibling packages (e.g. `@molecule/api-resource-article`) can register their
 * visibility rules without importing `@molecule/api-resource-comment`.
 *
 * @returns The shared policy map.
 */
function getPolicyMap(): Map<string, CommentResourceAccessCheck> {
  const holder = globalThis as typeof globalThis & {
    [POLICIES_KEY]?: Map<string, CommentResourceAccessCheck>
  }
  holder[POLICIES_KEY] ??= new Map<string, CommentResourceAccessCheck>()
  return holder[POLICIES_KEY]
}

/**
 * Process-wide map of canonical resource ID resolvers shared via
 * `Symbol.for('@molecule/api-resource/id-resolvers')`.
 *
 * @returns The shared resolver map.
 */
function getIdResolverMap(): Map<string, CommentResourceIdResolver> {
  const holder = globalThis as typeof globalThis & {
    [ID_RESOLVERS_KEY]?: Map<string, CommentResourceIdResolver>
  }
  holder[ID_RESOLVERS_KEY] ??= new Map<string, CommentResourceIdResolver>()
  return holder[ID_RESOLVERS_KEY]
}

/**
 * Process-wide set of resource types whose ID resolution was explicitly disabled via
 * `{ resolveResourceId: null }`, so default registrations do not re-enable it.
 */
function getIdResolverOptOutSet(): Set<string> {
  const holder = globalThis as typeof globalThis & {
    [ID_RESOLVER_OPTOUTS_KEY]?: Set<string>
  }
  holder[ID_RESOLVER_OPTOUTS_KEY] ??= new Set<string>()
  return holder[ID_RESOLVER_OPTOUTS_KEY]
}

/**
 * Process-wide map of resource type aliases (e.g. `'articles'` -> `'article'`) shared via
 * `Symbol.for('@molecule/api-resource/type-aliases')`.
 *
 * @returns The shared alias map.
 */
function getTypeAliasMap(): Map<string, string> {
  const holder = globalThis as typeof globalThis & {
    [TYPE_ALIASES_KEY]?: Map<string, string>
  }
  holder[TYPE_ALIASES_KEY] ??= new Map<string, string>()
  return holder[TYPE_ALIASES_KEY]
}

/**
 * Registers a canonical resource type alias (for example `'articles'` -> `'article'`) so
 * aliased routes read and write the exact same comment thread.
 *
 * @param alias - Alternate resource type slug.
 * @param canonicalType - Canonical resource type slug to store and query under.
 */
export function registerResourceTypeAlias(alias: string, canonicalType: string): void {
  const aliases = getTypeAliasMap()
  aliases.set(alias, canonicalType)
  const resolvedCanonical = resolveCanonicalResourceType(canonicalType)
  const policies = getPolicyMap()
  const optOuts = getIdResolverOptOutSet()
  const resolvers = getIdResolverMap()

  // Keep policies synchronized across the alias group regardless of registration order:
  // if only the alias had a policy, promote it to the canonical key so default router
  // initialization never replaces the group's effective policy; otherwise align the alias.
  if (!policies.has(resolvedCanonical) && policies.has(alias)) {
    const promotedPolicy = policies.get(alias)!
    policies.set(resolvedCanonical, promotedPolicy)
    for (const [otherAlias, target] of aliases.entries()) {
      if (resolveCanonicalResourceType(target) === resolvedCanonical) {
        policies.set(otherAlias, promotedPolicy)
      }
    }
  } else if (policies.has(resolvedCanonical)) {
    policies.set(alias, policies.get(resolvedCanonical)!)
  }

  if (optOuts.has(resolvedCanonical)) {
    optOuts.add(alias)
    resolvers.delete(alias)
  } else if (optOuts.has(alias)) {
    // Keep explicit `{ resolveResourceId: null }` opt-outs order-independent with alias
    // registration so opting out on an alias before registering the alias behaves identically
    // to registering the alias first.
    optOuts.add(resolvedCanonical)
    resolvers.delete(resolvedCanonical)
    for (const [otherAlias, target] of aliases.entries()) {
      if (resolveCanonicalResourceType(target) === resolvedCanonical) {
        optOuts.add(otherAlias)
        resolvers.delete(otherAlias)
      }
    }
  } else if (!resolvers.has(resolvedCanonical) && resolvers.has(alias)) {
    const promotedResolver = resolvers.get(alias)!
    resolvers.set(resolvedCanonical, promotedResolver)
    for (const [otherAlias, target] of aliases.entries()) {
      if (resolveCanonicalResourceType(target) === resolvedCanonical) {
        resolvers.set(otherAlias, promotedResolver)
      }
    }
  } else if (resolvers.has(resolvedCanonical)) {
    resolvers.set(alias, resolvers.get(resolvedCanonical)!)
  }
}

/**
 * Returns `canonicalType` plus every registered alias that resolves to `canonicalType`
 * (for example `['article', 'articles']` when `'articles' -> 'article'` is registered).
 * Pure read-only helper so collection reads and counts include rows written under an
 * explicitly registered alias without mutating stored rows on read.
 *
 * @param canonicalType - Canonical resource type slug.
 * @returns Array of matching resource type slugs (always starting with the canonical type).
 */
export function getAliasedResourceTypes(canonicalType: string): string[] {
  const resolved = resolveCanonicalResourceType(canonicalType)
  const types = new Set<string>([resolved])
  for (const [alias, target] of getTypeAliasMap().entries()) {
    if (resolveCanonicalResourceType(target) === resolved) {
      types.add(alias)
    }
  }
  return [...types]
}

/**
 * Removes a previously registered resource type alias.
 *
 * @param alias - Alias resource type slug to unregister.
 */
export function unregisterResourceTypeAlias(alias: string): void {
  getTypeAliasMap().delete(alias)
}

/**
 * Resolves a resource type slug to its registered canonical resource type (or returns it
 * unchanged when no alias is registered).
 *
 * @param resourceType - Incoming resource type slug.
 * @returns The canonical resource type slug.
 */
export function resolveCanonicalResourceType(resourceType: string): string {
  const aliases = getTypeAliasMap()
  let current = resourceType
  const seen = new Set<string>()
  while (aliases.has(current) && !seen.has(current)) {
    seen.add(current)
    current = aliases.get(current)!
  }
  return current
}

/**
 * Registers a parent-resource access policy for `resourceType` (or `'*'` as a
 * wildcard fallback for any resource type without a specific policy).
 *
 * Preserves any already-registered canonical ID resolver unless `options.resolveResourceId`
 * or `check.resolveResourceId` explicitly supplies a replacement (or `options.resolveResourceId`
 * is `null` to opt out).
 *
 * @param resourceType - Canonical resource type slug (e.g. `'article'`, `'project'`, `'*'`).
 * @param check - Predicate returning `true` when the viewer may perform `action`.
 * @param options - Optional canonical resource ID resolver and type alias configuration.
 */
export function registerResourceAccessPolicy(
  resourceType: string,
  check: CommentResourceAccessCheck,
  options?: RegisterResourceAccessPolicyOptions,
): void {
  const policies = getPolicyMap()
  const aliases = getTypeAliasMap()
  if (options?.canonicalResourceType) {
    registerResourceTypeAlias(resourceType, options.canonicalResourceType)
  }
  const canonical = resolveCanonicalResourceType(resourceType)
  policies.set(canonical, check)
  if (resourceType !== canonical) {
    policies.set(resourceType, check)
  }
  // Keep every alias mapping to this canonical resource type synchronized so
  // plural aliases (such as `'articles'`) can never bypass a custom `'article'` policy.
  for (const [alias, target] of aliases.entries()) {
    if (resolveCanonicalResourceType(target) === canonical) {
      policies.set(alias, check)
    }
  }

  const resolvers = getIdResolverMap()
  const optOuts = getIdResolverOptOutSet()
  if (options?.resolveResourceId === null) {
    resolvers.delete(canonical)
    resolvers.delete(resourceType)
    optOuts.add(canonical)
    optOuts.add(resourceType)
    for (const [alias, target] of aliases.entries()) {
      if (resolveCanonicalResourceType(target) === canonical) {
        resolvers.delete(alias)
        optOuts.add(alias)
      }
    }
  } else {
    const resolver = options?.resolveResourceId ?? check.resolveResourceId
    if (resolver) {
      resolvers.set(canonical, resolver)
      optOuts.delete(canonical)
      if (resourceType !== canonical) {
        resolvers.set(resourceType, resolver)
        optOuts.delete(resourceType)
      }
      for (const [alias, target] of aliases.entries()) {
        if (resolveCanonicalResourceType(target) === canonical) {
          resolvers.set(alias, resolver)
          optOuts.delete(alias)
        }
      }
    }
  }
}

/**
 * Registers a standalone canonical resource ID resolver for `resourceType` (or `'*'`).
 *
 * @param resourceType - Canonical resource type slug (e.g. `'article'`).
 * @param resolver - Function mapping an input resource identifier to its canonical immutable ID, or `null` when missing.
 */
export function registerResourceIdResolver(
  resourceType: string,
  resolver: CommentResourceIdResolver,
): void {
  const resolvers = getIdResolverMap()
  const optOuts = getIdResolverOptOutSet()
  const canonical = resolveCanonicalResourceType(resourceType)
  resolvers.set(canonical, resolver)
  optOuts.delete(canonical)
  if (resourceType !== canonical) {
    resolvers.set(resourceType, resolver)
    optOuts.delete(resourceType)
  }
  for (const [alias, target] of getTypeAliasMap().entries()) {
    if (resolveCanonicalResourceType(target) === canonical) {
      resolvers.set(alias, resolver)
      optOuts.delete(alias)
    }
  }
}

/**
 * Removes a previously registered canonical resource ID resolver.
 *
 * @param resourceType - Canonical resource type slug to unregister.
 */
export function unregisterResourceIdResolver(resourceType: string): void {
  const resolvers = getIdResolverMap()
  const canonical = resolveCanonicalResourceType(resourceType)
  resolvers.delete(resourceType)
  resolvers.delete(canonical)
  for (const [alias, target] of getTypeAliasMap().entries()) {
    if (resolveCanonicalResourceType(target) === canonical) {
      resolvers.delete(alias)
    }
  }
}

/**
 * Returns the canonical resource ID resolver registered for `resourceType` (checking its
 * canonical alias first), falling back to the policy's attached `resolveResourceId` hook or `'*'`.
 *
 * @param resourceType - Resource type slug or alias.
 * @returns The matching resolver, or `undefined` when identifiers are used as-is.
 */
export function getResourceIdResolver(resourceType: string): CommentResourceIdResolver | undefined {
  const canonical = resolveCanonicalResourceType(resourceType)
  const optOuts = getIdResolverOptOutSet()
  // Explicit `{ resolveResourceId: null }` on either the raw type or its canonical alias
  // takes strict precedence over attached policy resolvers and wildcard `'*'` resolvers.
  if (optOuts.has(resourceType) || optOuts.has(canonical)) {
    return undefined
  }
  const resolvers = getIdResolverMap()
  const direct = resolvers.get(canonical) ?? resolvers.get(resourceType)
  if (direct) return direct
  const policies = getPolicyMap()
  const policyResolver =
    policies.get(canonical)?.resolveResourceId ?? policies.get(resourceType)?.resolveResourceId
  if (policyResolver) return policyResolver
  if (optOuts.has('*')) {
    return undefined
  }
  return resolvers.get('*') ?? policies.get('*')?.resolveResourceId
}

/**
 * Resolves a caller-supplied `resourceId` to its canonical immutable identifier when a
 * resolver is registered for `resourceType`. Returns the input `resourceId` unchanged when
 * no resolver is registered, or `null` when a registered resolver reports no matching resource.
 *
 * @param resourceType - Resource type slug or alias.
 * @param resourceId - Caller-supplied resource identifier (ID or alias such as a slug).
 * @returns The canonical resource ID, or `null` when a registered resolver finds no target.
 */
export async function resolveCommentResourceId(
  resourceType: string,
  resourceId: string,
): Promise<string | null> {
  const target = await resolveCommentResourceTarget(resourceType, resourceId)
  return target ? target.resourceId : null
}

/**
 * Resolves both canonical resource type (e.g. `'articles'` -> `'article'`) and canonical
 * immutable resource ID (e.g. article slug -> UUID) in a single lookup. Returns `null` when
 * a registered ID resolver (or the cold-start `articles` table lookup) reports no target.
 *
 * @param resourceType - Incoming resource type slug or alias.
 * @param resourceId - Incoming resource identifier or alias.
 * @returns The canonical `{ resourceType, resourceId }`, or `null` when missing.
 */
export async function resolveCommentResourceTarget(
  resourceType: string,
  resourceId: string,
): Promise<CanonicalCommentTarget | null> {
  const canonicalType = resolveCanonicalResourceType(resourceType)
  const resolver = getResourceIdResolver(resourceType)
  let resolvedId = resourceId
  if (resolver) {
    const resolved = await resolver({ resourceType: canonicalType, resourceId })
    if (typeof resolved !== 'string') return null
    const trimmed = resolved.trim()
    if (!trimmed) return null
    resolvedId = trimmed
  }
  // Cold-start article canonicalization when no explicit policy is registered yet.
  // Preserve `canonicalType` and `resolvedId` when an explicit standalone ID resolver is active
  // so standalone identity or plural resolvers are not silently rewritten to `('article', uuid)`.
  if (getPolicyMap().size === 0 && ARTICLE_TYPES.has(canonicalType) && hasStore()) {
    const builtin = await lookupBuiltinArticle(resolvedId)
    if (builtin.tablePresent) {
      if (!builtin.row) return null
      return {
        resourceType: resolver ? canonicalType : 'article',
        resourceId: resolver ? resolvedId : builtin.row.id,
      }
    }
  }
  return { resourceType: canonicalType, resourceId: resolvedId }
}

/**
 * Removes a previously registered parent-resource access policy (and its ID resolver and alias).
 *
 * @param resourceType - Resource type slug to unregister.
 */
export function unregisterResourceAccessPolicy(resourceType: string): void {
  const policies = getPolicyMap()
  const resolvers = getIdResolverMap()
  const optOuts = getIdResolverOptOutSet()
  const aliases = getTypeAliasMap()
  const canonical = resolveCanonicalResourceType(resourceType)
  policies.delete(resourceType)
  policies.delete(canonical)
  resolvers.delete(resourceType)
  resolvers.delete(canonical)
  optOuts.delete(resourceType)
  optOuts.delete(canonical)
  for (const [alias, target] of [...aliases.entries()]) {
    if (alias === resourceType || resolveCanonicalResourceType(target) === canonical) {
      policies.delete(alias)
      resolvers.delete(alias)
      optOuts.delete(alias)
      aliases.delete(alias)
    }
  }
}

/**
 * Removes all registered parent-resource access policies, ID resolvers, and type aliases. Intended for tests.
 */
export function clearResourceAccessPolicies(): void {
  getPolicyMap().clear()
  getIdResolverMap().clear()
  getIdResolverOptOutSet().clear()
  getTypeAliasMap().clear()
}

/**
 * Returns the access policy registered for `resourceType`, always preferring the canonical
 * resource type's policy over any stale alias entry, then falling back to `'*'`.
 *
 * @param resourceType - Resource type slug or alias.
 * @returns The matching policy predicate, or `undefined` when unrestricted.
 */
export function getResourceAccessPolicy(
  resourceType: string,
): CommentResourceAccessCheck | undefined {
  const policies = getPolicyMap()
  const canonical = resolveCanonicalResourceType(resourceType)
  return policies.get(canonical) ?? policies.get(resourceType) ?? policies.get('*')
}

/**
 * Returns `true` when at least one parent-resource access policy is registered.
 *
 * @returns Whether any access policy is active.
 */
export function hasResourceAccessPolicies(): boolean {
  return getPolicyMap().size > 0
}

/**
 * Resolves `(resourceType, resourceId)` ONCE to its canonical target and evaluates the
 * registered parent-resource access policy (or, on a cold start with zero registered policies,
 * the built-in `articles` table draft guard when that table exists) against that exact
 * resolved identity.
 *
 * Returns the canonical `{ resourceType, resourceId }` when access is permitted, or `null`
 * when denied or missing. Callers should pass the returned target directly to comment queries
 * with `{ resolved: true }` so aliases are never resolved a second time after authorization.
 *
 * @param resourceType - Resource type slug or alias.
 * @param resourceId - Parent resource identifier or alias.
 * @param action - `'read'`, `'create'`, or `'moderate'`.
 * @param viewerId - Signed-in viewer ID, or `null`/`undefined` for anonymous callers.
 * @param options - Optional access evaluation flags (`requirePolicy`).
 * @returns The authorized canonical target, or `null` when denied or missing.
 */
export async function authorizeCommentResource(
  resourceType: string,
  resourceId: string,
  action: CommentResourceAction,
  viewerId?: string | null,
  options?: { requirePolicy?: boolean },
): Promise<CanonicalCommentTarget | null> {
  const policies = getPolicyMap()
  if (policies.size === 0) {
    if (options?.requirePolicy) return null
    const canonicalType = resolveCanonicalResourceType(resourceType)
    const resolver = getResourceIdResolver(resourceType)
    let resolvedId = resourceId
    if (resolver) {
      const resolved = await resolver({ resourceType: canonicalType, resourceId })
      if (typeof resolved !== 'string' || !resolved.trim()) return null
      resolvedId = resolved.trim()
    }
    // Cold-start defense-in-depth: even before createArticleHandlers() or createArticleRouter()
    // is called, enforce article draft visibility, creation, and author moderation whenever the
    // `articles` table exists in the bonded database (even when a standalone ID resolver for
    // `'article'` or wildcard `'*'` was registered without an access policy).
    if (ARTICLE_TYPES.has(canonicalType) && hasStore()) {
      const builtin = await lookupBuiltinArticle(resolvedId)
      if (builtin.tablePresent) {
        if (!evaluateBuiltinArticleRow(builtin.row, action, viewerId)) return null
        return {
          resourceType: resolver ? canonicalType : 'article',
          resourceId: resolver ? resolvedId : builtin.row!.id,
        }
      }
    }
    // Moderation (non-owner deletion) never fails open without a registered policy.
    if (action === 'moderate') return null
    return { resourceType: canonicalType, resourceId: resolvedId }
  }

  const policy = getResourceAccessPolicy(resourceType)
  if (!policy) return null
  const target = await resolveCommentResourceTarget(resourceType, resourceId)
  if (!target) return null
  if (action === 'create' && ARTICLE_TYPES.has(target.resourceType) && hasStore()) {
    const activeTx = getActiveTransaction()
    const heldAls = (
      globalThis as typeof globalThis & {
        [key: symbol]: {
          getStore?: () => ReadonlyMap<object, { prePolicyArticleId?: string | null }> | undefined
        }
      }
    )[Symbol.for('@molecule/api-resource/tx-mutation-held-v2')]
    const frame = activeTx ? heldAls?.getStore?.()?.get(activeTx) : undefined
    if (frame && frame.prePolicyArticleId === undefined) {
      const pre = await lookupBuiltinArticle(target.resourceId)
      if (pre.tablePresent && pre.row) {
        frame.prePolicyArticleId = pre.row.id
      }
    }
  }
  const allowed = Boolean(
    await policy({
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      action,
      viewerId,
    }),
  )
  return allowed ? target : null
}

/**
 * Evaluates the registered access policy (and canonical ID resolver, if any) for
 * `(resourceType, resourceId)`.
 *
 * - If a canonical ID resolver is registered and returns `null`/`undefined`, returns `false`.
 * - When no policies are registered in the process at all, returns `true` unless
 *   `options.requirePolicy` is `true` (in which case it fails closed with `false`).
 * - Once any resource access policy is registered, unregistered resource types fail closed
 *   (`false`) unless a `'*'` wildcard policy explicitly allows them.
 *
 * @param resourceType - Resource type slug or alias.
 * @param resourceId - The parent resource identifier.
 * @param action - `'read'`, `'create'`, or `'moderate'`.
 * @param viewerId - The signed-in viewer ID, or `null`/`undefined` for anonymous callers.
 * @param options - Optional access evaluation flags (`requirePolicy`).
 * @returns Whether access is permitted.
 */
export async function canAccessCommentResource(
  resourceType: string,
  resourceId: string,
  action: CommentResourceAction,
  viewerId?: string | null,
  options?: { requirePolicy?: boolean },
): Promise<boolean> {
  return (
    (await authorizeCommentResource(resourceType, resourceId, action, viewerId, options)) !== null
  )
}
