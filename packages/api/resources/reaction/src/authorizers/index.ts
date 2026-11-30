/**
 * Reaction parent-resource access policies and authorizers.
 *
 * Reactions are user-scoped — users can only add/remove their own reactions.
 *
 * For polymorphic attachment reads and writes (`/:resourceType/:resourceId/reactions`),
 * sibling resource packages (such as `@molecule/api-resource-article`) and app code can
 * register a parent-resource access policy via {@link registerReactionResourceAccessPolicy}
 * (sharing the `Symbol.for('@molecule/api-resource/access-policies')` registry with
 * `@molecule/api-resource-comment`). When a policy is registered for a resource type
 * (or `'*'`), every reaction read/write enforces it and returns `404` when denied, and
 * `addReaction` runs the check and insert inside a single database transaction when the
 * bonded pool supports transactions.
 *
 * @module
 */

/**
 * The kind of reaction operation requesting access to the parent resource.
 */
export type ReactionResourceAction = 'read' | 'create'

/**
 * Context passed to a registered parent-resource access policy.
 */
export interface ReactionResourceAccessContext {
  /** The polymorphic parent resource type (e.g. `'article'`, `'post'`, `'project'`). */
  resourceType: string
  /** The polymorphic parent resource identifier. */
  resourceId: string
  /** Whether the caller is reading/removing (`'read'`) or adding (`'create'`) a reaction. */
  action: ReactionResourceAction
  /** The signed-in user ID, or `null`/`undefined` for anonymous callers. */
  viewerId?: string | null
}

/**
 * Predicate deciding whether a viewer may read or add reactions on a parent resource.
 */
export type ReactionResourceAccessCheck = (
  context: ReactionResourceAccessContext,
) => boolean | Promise<boolean>

/**
 * Thrown by `addReaction` when a registered parent-resource access policy denies access.
 * Handlers translate this to HTTP `404` so private or missing parents are not distinguished.
 */
export class ReactionResourceAccessError extends Error {
  /** HTTP status code to return for a denied or missing parent resource. */
  readonly statusCode = 404
  /** Stable i18n error key matching `@molecule/api-resource`. */
  readonly errorKey = 'resource.error.notFound'
  /** The parent resource type that was denied. */
  readonly resourceType: string
  /** The parent resource identifier that was denied. */
  readonly resourceId: string

  /**
   * Creates an access-denied error for a reaction's parent resource.
   *
   * @param resourceType - The parent resource type.
   * @param resourceId - The parent resource identifier.
   */
  constructor(resourceType: string, resourceId: string) {
    super(`Resource not accessible for reactions: ${resourceType}/${resourceId}`)
    this.name = 'ReactionResourceAccessError'
    this.resourceType = resourceType
    this.resourceId = resourceId
  }
}

const POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')

/**
 * Shared process-wide map of parent-resource access policies across polymorphic
 * resource packages (`comments`, `reactions`, etc.).
 *
 * @returns The shared policy map.
 */
function getPolicyMap(): Map<string, ReactionResourceAccessCheck> {
  const holder = globalThis as typeof globalThis & {
    [POLICIES_KEY]?: Map<string, ReactionResourceAccessCheck>
  }
  holder[POLICIES_KEY] ??= new Map<string, ReactionResourceAccessCheck>()
  return holder[POLICIES_KEY]
}

/**
 * Registers a parent-resource access policy for `resourceType` (or `'*'` as a
 * wildcard fallback for any resource type without a specific policy).
 *
 * @param resourceType - Canonical resource type slug (e.g. `'article'`, `'project'`, `'*'`).
 * @param check - Predicate returning `true` when the viewer may perform `action`.
 */
export function registerReactionResourceAccessPolicy(
  resourceType: string,
  check: ReactionResourceAccessCheck,
): void {
  getPolicyMap().set(resourceType, check)
}

/**
 * Removes a previously registered parent-resource access policy.
 *
 * @param resourceType - Canonical resource type slug to unregister.
 */
export function unregisterReactionResourceAccessPolicy(resourceType: string): void {
  getPolicyMap().delete(resourceType)
}

/**
 * Removes all registered parent-resource access policies. Intended for tests.
 */
export function clearReactionResourceAccessPolicies(): void {
  getPolicyMap().clear()
}

/**
 * Returns the access policy registered for `resourceType`, falling back to `'*'`.
 *
 * @param resourceType - Canonical resource type slug.
 * @returns The matching policy predicate, or `undefined` when unrestricted.
 */
export function getReactionResourceAccessPolicy(
  resourceType: string,
): ReactionResourceAccessCheck | undefined {
  const policies = getPolicyMap()
  return policies.get(resourceType) ?? policies.get('*')
}

/**
 * Returns `true` when at least one parent-resource access policy is registered.
 *
 * @returns Whether any access policy is active.
 */
export function hasReactionResourceAccessPolicies(): boolean {
  return getPolicyMap().size > 0
}

/**
 * Evaluates the registered access policy for `(resourceType, resourceId)`.
 * When no policies are registered at all, returns `true`. Once any resource
 * access policy is registered, unregistered resource types fail closed (`false`)
 * unless a `'*'` wildcard policy explicitly allows them.
 *
 * @param resourceType - Canonical resource type slug.
 * @param resourceId - The parent resource identifier.
 * @param action - `'read'` or `'create'`.
 * @param viewerId - The signed-in viewer ID, or `null`/`undefined` for anonymous callers.
 * @returns Whether access is permitted.
 */
export async function canAccessReactionResource(
  resourceType: string,
  resourceId: string,
  action: ReactionResourceAction,
  viewerId?: string | null,
): Promise<boolean> {
  const policies = getPolicyMap()
  if (policies.size === 0) return true
  const policy = policies.get(resourceType) ?? policies.get('*')
  if (!policy) return false
  return Boolean(await policy({ resourceType, resourceId, action, viewerId }))
}
