/**
 * Zero-dependency audited impersonation provider for molecule.dev.
 *
 * Implements `@molecule/api-impersonation` on Node's built-in `node:crypto`.
 * Every start is checked against a fixed policy before a session exists:
 *
 * - a non-empty `reason` is required (it goes into the audit trail);
 * - an actor can never impersonate themselves;
 * - no nested impersonation: refused when `currentImpersonationSessionId` is
 *   set, and when the actor is being impersonated right now;
 * - only actors holding an allowed role (default `admin`, `superadmin`,
 *   `owner`, `support`) may impersonate;
 * - targets holding a protected role (default `admin`, `superadmin`,
 *   `owner`) can never be impersonated;
 * - sessions last 30 minutes by default and never more than 2 hours.
 *
 * Tokens carry 256 bits from the system CSPRNG, are returned once, and are
 * stored only as their SHA-256 hash, compared with `timingSafeEqual`.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-impersonation'
 * import { createProvider } from '@molecule/api-impersonation-default'
 *
 * // Once at startup. With @molecule/api-audit bonded, every start, end, expiry
 * // and denied attempt is recorded there automatically.
 * setProvider(
 *   createProvider({
 *     allowedActorRoles: ['admin', 'support'], // YOUR roles that may impersonate
 *     maxTtlSeconds: 60 * 60, // 1 hour (can only be lowered below 2 hours)
 *     requireAudit: true, // refuse to start when there is nowhere to record it
 *     store: impersonationStore, // YOUR ImpersonationSessionStore over the database
 *   }),
 * )
 * ```
 *
 * @example
 * ```typescript
 * // A database-backed store (Postgres shown). markEnded MUST be atomic.
 * import type { ImpersonationSessionStore } from '@molecule/api-impersonation-default'
 *
 * export const impersonationStore: ImpersonationSessionStore = {
 *   insert: async (r) => {
 *     await db.query(
 *       `INSERT INTO impersonation_sessions (id, actor_id, target_user_id, reason, started_at,
 *          expires_at, ended_at, ended_by, token_hash, ip_address, user_agent)
 *        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
 *       [r.id, r.actorId, r.targetUserId, r.reason, r.startedAt, r.expiresAt, r.endedAt,
 *        r.endedBy, r.tokenHash, r.ipAddress, r.userAgent],
 *     )
 *   },
 *   findById: async (id) => toRecord(await db.one('SELECT * FROM impersonation_sessions WHERE id = $1', [id])),
 *   markEnded: async (id, endedAt, endedBy) =>
 *     toRecord(
 *       await db.one(
 *         `UPDATE impersonation_sessions SET ended_at = $2, ended_by = $3
 *          WHERE id = $1 AND ended_at IS NULL RETURNING *`,
 *         [id, endedAt, endedBy],
 *       ),
 *     ),
 *   listOpen: async (filter = {}) =>
 *     (await db.many(
 *       `SELECT * FROM impersonation_sessions WHERE ended_at IS NULL
 *          AND ($1::text IS NULL OR actor_id = $1) AND ($2::text IS NULL OR target_user_id = $2)`,
 *       [filter.actorId ?? null, filter.targetUserId ?? null],
 *     )).map(toRecord),
 * }
 * ```
 *
 * @remarks
 * - **The default `provider` keeps sessions in memory.** A restart ends every
 *   session, and API instances behind a load balancer do not share them. Run
 *   more than one instance? Pass a database-backed `store` to `createProvider()`.
 * - **Roles are required input.** `start()` throws `roles_required` (HTTP 500,
 *   a bug in the route) when `actorRoles` or `targetRoles` is missing; read both
 *   from your user store, never from the request body. Use `[]` for a user
 *   with no roles.
 * - **Role names are matched case-insensitively.** Set `protectedRoles` and
 *   `allowedActorRoles` to your app's role names; an empty list turns that
 *   check off.
 * - **Audit:** entries go to the `audit` function when given, else to the bonded
 *   `@molecule/api-audit` provider (looked up on every call), else nowhere
 *   (or, with `requireAudit: true`, starts are refused). A start whose entry
 *   cannot be written is rolled back and throws `audit_unavailable`; end,
 *   expiry and denial entries never block (a failure is logged). Entries
 *   never contain the token or its hash.
 * - **Expiry:** an expired session verifies as `null` and is closed with an
 *   `impersonation.expire` entry the next time it is touched (`verify`,
 *   `end`, `listActive`, or any `start`).
 *
 * @see https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
 *
 * @module
 */

export * from './browser-guard.js'
export * from './memory-store.js'
export * from './provider.js'
export * from './types.js'
