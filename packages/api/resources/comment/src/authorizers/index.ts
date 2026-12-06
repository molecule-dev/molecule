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
 * Predicate deciding whether a viewer may read or create comments on a parent resource.
 */
export type CommentResourceAccessCheck = (
  context: CommentResourceAccessContext,
) => boolean | Promise<boolean>

/**
 * Thrown by `createComment` when a registered parent-resource access policy denies access.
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

const POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')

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
 * Registers a parent-resource access policy for `resourceType` (or `'*'` as a
 * wildcard fallback for any resource type without a specific policy).
 *
 * @param resourceType - Canonical resource type slug (e.g. `'article'`, `'project'`, `'*'`).
 * @param check - Predicate returning `true` when the viewer may perform `action`.
 */
export function registerResourceAccessPolicy(
  resourceType: string,
  check: CommentResourceAccessCheck,
): void {
  getPolicyMap().set(resourceType, check)
}

/**
 * Removes a previously registered parent-resource access policy.
 *
 * @param resourceType - Canonical resource type slug to unregister.
 */
export function unregisterResourceAccessPolicy(resourceType: string): void {
  getPolicyMap().delete(resourceType)
}

/**
 * Removes all registered parent-resource access policies. Intended for tests.
 */
export function clearResourceAccessPolicies(): void {
  getPolicyMap().clear()
}

/**
 * Returns the access policy registered for `resourceType`, falling back to `'*'`.
 *
 * @param resourceType - Canonical resource type slug.
 * @returns The matching policy predicate, or `undefined` when unrestricted.
 */
export function getResourceAccessPolicy(
  resourceType: string,
): CommentResourceAccessCheck | undefined {
  const policies = getPolicyMap()
  return policies.get(resourceType) ?? policies.get('*')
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
export async function canAccessCommentResource(
  resourceType: string,
  resourceId: string,
  action: CommentResourceAction,
  viewerId?: string | null,
): Promise<boolean> {
  const policies = getPolicyMap()
  if (policies.size === 0) return true
  const policy = policies.get(resourceType) ?? policies.get('*')
  if (!policy) return false
  return Boolean(await policy({ resourceType, resourceId, action, viewerId }))
}
