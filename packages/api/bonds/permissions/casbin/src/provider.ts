/**
 * Casbin-based implementation of the permissions provider.
 *
 * Uses Casbin's RBAC model for role-based access control: custom model
 * definitions, policy files, and external adapters for persistent storage.
 *
 * @remarks
 * This bond is RBAC-only — it does NOT evaluate the `Permission.conditions`
 * (ABAC) the {@link PermissionsProvider} contract carries; the `custom` bond
 * does. To avoid a silent fail-open on a provider swap (a conditional grant
 * becoming an unconditional Casbin policy → privilege escalation), this bond
 * REJECTS conditional permissions at registration ({@link assertNoAbacConditions}).
 * Apps needing attribute-based conditions must bond `@molecule/api-permissions-custom`.
 *
 * @module
 */

import type { Enforcer } from 'casbin'
import { FileAdapter, newEnforcer, newModel } from 'casbin'

import type { CreateRole, Permission, PermissionsProvider, Role } from '@molecule/api-permissions'

import type { CasbinPermissionsOptions } from './types.js'

/**
 * [M5-1] Reject a permission carrying ABAC `conditions`. The Casbin bond enforces
 * only RBAC (subject, action, resource) and cannot evaluate conditions, so silently
 * registering a conditional permission would grant it UNCONDITIONALLY — a fail-open
 * that turns a "delete only your own record" grant into "delete any record" on a
 * `custom`→`casbin` swap. Fail loud here so the divergence can never become a silent
 * privilege escalation; use `@molecule/api-permissions-custom` for conditional perms.
 *
 * @param perm - The permission being registered.
 * @throws {Error} When `perm.conditions` is a non-empty object.
 */
function assertNoAbacConditions(perm: Permission): void {
  if (perm.conditions && Object.keys(perm.conditions).length > 0) {
    throw new Error(
      `The casbin permissions bond is RBAC-only and does not enforce ABAC conditions on ` +
        `'${perm.action}'/'${perm.resource}'; registering it would grant the permission ` +
        `unconditionally. Use @molecule/api-permissions-custom for conditional permissions.`,
    )
  }
}

/** Default RBAC model definition for Casbin. */
const DEFAULT_MODEL = `
[request_definition]
r = sub, act, obj

[policy_definition]
p = sub, act, obj

[role_definition]
g = _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
`.trim()

/** In-memory store for role definitions (id, name, description, permissions). */
interface RoleRecord {
  /** Unique identifier for this role. */
  id: string
  /** Human-readable role name. */
  name: string
  /** Optional description. */
  description?: string
  /** Permissions associated with this role. */
  permissions: Permission[]
  /** Optional scope. */
  scope?: string
}

/**
 * Creates a Casbin-backed permissions provider implementing the
 * `PermissionsProvider` interface. If no options are provided, uses
 * a default RBAC model with in-memory policy storage.
 *
 * @param options - Casbin configuration options.
 * @returns A `PermissionsProvider` backed by Casbin.
 */
export const createProvider = (options?: CasbinPermissionsOptions): PermissionsProvider => {
  let enforcer: Promise<Enforcer> | undefined

  /** Auto-incrementing counter for role IDs, scoped per provider instance. */
  let roleIdCounter = 0

  /** In-memory role metadata store (Casbin only stores policies, not role metadata). */
  const roles = new Map<string, RoleRecord>()

  const initialise = async (): Promise<Enforcer> => {
    const policyPath = options?.policyPath
    const configuredPath = options?.modelPath
    let instance: Enforcer
    if (options?.modelText === undefined && configuredPath) {
      const adapter = options?.adapter ?? policyPath
      instance = adapter
        ? await newEnforcer(configuredPath, adapter)
        : await newEnforcer(configuredPath)
    } else {
      const model = newModel()
      model.loadModelFromText(options?.modelText ?? DEFAULT_MODEL)
      const adapter = options?.adapter ?? (policyPath ? new FileAdapter(policyPath) : undefined)
      instance = adapter ? await newEnforcer(model, adapter) : await newEnforcer(model)
    }
    if (policyPath && !options?.adapter) instance.enableAutoSave(false)
    return instance
  }

  /**
   * Share a single enforcer initialization across concurrent callers.
   * @returns The Casbin enforcer.
   */
  const getEnforcer = (): Promise<Enforcer> => {
    enforcer ??= initialise().catch((error: unknown) => {
      enforcer = undefined
      throw error
    })
    return enforcer
  }

  /**
   * Generates a unique role ID.
   *
   * @returns A unique role identifier string.
   */
  const generateRoleId = (): string => {
    roleIdCounter++
    return `role-${roleIdCounter}`
  }

  /**
   * Generates a unique permission ID.
   *
   * @returns A unique permission identifier string.
   */
  const generatePermissionId = (): string => {
    return `perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  /**
   * Finds a role record by name.
   *
   * @param roleName - The role name to search for.
   * @returns The role record, or undefined.
   */
  const findRoleByName = (roleName: string): RoleRecord | undefined => {
    for (const record of roles.values()) {
      if (record.name === roleName) return record
    }
    return undefined
  }

  return {
    async can(
      subject: string,
      action: string,
      resource: string,
      _context?: Record<string, unknown>,
    ): Promise<boolean> {
      const e = await getEnforcer()
      return e.enforce(subject, action, resource)
    },

    async assign(subject: string, role: string, scope?: string): Promise<void> {
      assertNoScope(scope)
      const e = await getEnforcer()
      await e.addGroupingPolicy(subject, role)
    },

    async revoke(subject: string, role: string, scope?: string): Promise<void> {
      assertNoScope(scope)
      const e = await getEnforcer()
      await e.removeGroupingPolicy(subject, role)
    },

    async getRoles(subject: string): Promise<Role[]> {
      const e = await getEnforcer()
      const roleNames = await e.getRolesForUser(subject)
      return roleNames.map((name) => {
        const record = findRoleByName(name)
        if (record) {
          return {
            id: record.id,
            name: record.name,
            description: record.description,
            permissions: record.permissions.map(copyPermission),
            scope: record.scope,
          }
        }
        // Role exists in Casbin but not in our metadata store
        return {
          id: name,
          name,
          permissions: [],
        }
      })
    },

    async createRole(role: CreateRole): Promise<Role> {
      const permissions = role.permissions.map((permission) =>
        copyPermission({ ...permission, id: permission.id || generatePermissionId() }),
      )
      // Validate every rule before a call can persist any unconditional grant.
      permissions.forEach(assertNoAbacConditions)

      const e = await getEnforcer()
      const keys = new Set<string>()
      const missing: string[][] = []
      for (const permission of permissions) {
        const rule = [role.name, permission.action, permission.resource]
        const key = JSON.stringify(rule)
        if (keys.has(key)) continue
        keys.add(key)
        if (!(await e.hasPolicy(...rule))) missing.push(rule)
      }
      const [first] = missing
      if (missing.length > 1) await e.addPolicies(missing)
      else if (first) await e.addPolicy(...first)

      const id = generateRoleId()
      const record: RoleRecord = {
        id,
        name: role.name,
        description: role.description,
        permissions,
      }
      roles.set(id, record)

      return {
        id,
        name: role.name,
        description: role.description,
        permissions: permissions.map(copyPermission),
      }
    },

    async deleteRole(roleId: string): Promise<void> {
      const e = await getEnforcer()
      const record = roles.get(roleId)

      if (record) {
        // Remove all policies for this role
        await e.removeFilteredPolicy(0, record.name)
        // Remove all grouping policies (role assignments)
        await e.removeFilteredGroupingPolicy(1, record.name)
        roles.delete(roleId)
      }
    },

    async getPermissions(role: string): Promise<Permission[]> {
      const record = findRoleByName(role)
      if (record) return record.permissions.map(copyPermission)

      // Fall back to reading from Casbin policies
      const e = await getEnforcer()
      const policies = await e.getFilteredPolicy(0, role)
      return policies.map((policy, index) => ({
        id: `policy-${index}`,
        action: policy[1],
        resource: policy[2],
      }))
    },

    async addPermission(role: string, permission: Permission): Promise<void> {
      assertNoAbacConditions(permission) // [M5-1] no silent fail-open on a conditional perm
      const e = await getEnforcer()
      await e.addPolicy(role, permission.action, permission.resource)

      const record = findRoleByName(role)
      if (record) {
        record.permissions.push({
          ...copyPermission(permission),
          id: permission.id || generatePermissionId(),
        })
      }
    },

    async removePermission(role: string, permissionId: string): Promise<void> {
      const record = findRoleByName(role)
      if (record) {
        const perm = record.permissions.find((p) => p.id === permissionId)
        if (perm) {
          const e = await getEnforcer()
          await e.removePolicy(role, perm.action, perm.resource)
          record.permissions = record.permissions.filter((p) => p.id !== permissionId)
        }
      }
    },
  }
}

/**
 * Reject assignments that the configured RBAC contract cannot scope.
 * @param scope - An optional scope from the permissions API.
 */
function assertNoScope(scope: string | undefined): void {
  if (scope !== undefined) {
    throw new Error(
      'Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider.',
    )
  }
}

/**
 * Return permission metadata detached from the stored rule.
 * @param permission - The source rule.
 * @returns The detached metadata.
 */
function copyPermission(permission: Permission): Permission {
  return permission.conditions
    ? { ...permission, conditions: { ...permission.conditions } }
    : { ...permission }
}

/** Lazily-initialized default provider instance. */
let _provider: PermissionsProvider | null = null

/**
 * Default Casbin permissions provider instance. Lazily initialises on first
 * property access using the default RBAC model.
 */
export const provider: PermissionsProvider = new Proxy({} as PermissionsProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
