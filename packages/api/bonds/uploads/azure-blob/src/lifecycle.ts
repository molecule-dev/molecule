/**
 * Process-lifecycle integration for the Azure Blob Storage uploads bond.
 *
 * Optional and dynamic — a project without `@molecule/api-process-lifecycle` imports this bond
 * unchanged. With the package present, `/health/ready` reports whether the container answers a
 * `Get Container Properties` request (NON-critical: an upload outage does not stop the API
 * serving). There is no shutdown hook: the bond holds no client or connection of its own.
 *
 * @module
 */

/** Runtime import specifier kept in a variable so the package stays optional. */
const PROCESS_LIFECYCLE = '@molecule/api-process-lifecycle'

/**
 * The part of `@molecule/api-process-lifecycle` this bond calls, typed here so the package stays
 * an optional runtime import rather than a dependency.
 */
export interface ProcessLifecycleRegistrar {
  /**
   * Registers a readiness check (`registerReadinessCheck` from `@molecule/api-process-lifecycle`).
   * @param check - The check.
   */
  registerReadinessCheck(check: {
    name: string
    check: () => Promise<void>
    timeoutMs?: number
    critical?: boolean
    description?: string
  }): unknown
}

/**
 * Loads `@molecule/api-process-lifecycle`; rejects when it is not installed.
 * @returns The module.
 */
const loadProcessLifecycle = (): Promise<ProcessLifecycleRegistrar> => import(PROCESS_LIFECYCLE)

/**
 * Register the storage readiness check with the bonded process-lifecycle provider, when that
 * package is installed.
 *
 * @param resources - The probe this bond owns.
 * @param resources.ping - Proves the container is reachable; rejects when it is not.
 * @param load - Loads the lifecycle module (the real package by default).
 */
export function registerLifecycleIntegration(
  resources: { ping: () => Promise<void> },
  load: () => Promise<ProcessLifecycleRegistrar> = loadProcessLifecycle,
): void {
  void load()
    .then((lifecycle) => {
      lifecycle.registerReadinessCheck({
        name: 'storage',
        // The request is billed: a slow/failed container should be visible but must not
        // remove a serving instance from rotation.
        critical: false,
        timeoutMs: 2_000,
        description: 'Azure Blob container answers a Get Container Properties request',
        check: resources.ping,
      })
    })
    .catch((_error) => {
      // @molecule/api-process-lifecycle is not installed — nothing to wire.
    })
}
