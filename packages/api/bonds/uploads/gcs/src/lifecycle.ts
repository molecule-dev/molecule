/**
 * Process-lifecycle integration for the Google Cloud Storage uploads bond.
 *
 * Optional and dynamic — a project without `@molecule/api-process-lifecycle` imports this bond
 * unchanged. With the package present, `/health/ready` reports whether the bucket answers a
 * metadata read (NON-critical: an upload outage does not stop the API serving). There is no
 * shutdown hook: requests go through the global `fetch`, so the bond holds no client to close.
 *
 * @module
 */

/** Runtime import specifier kept in a variable so the package stays optional. */
const PROCESS_LIFECYCLE = '@molecule/api-process-lifecycle'

/**
 * The part of `@molecule/api-process-lifecycle` this integration calls, declared here so the
 * package needs no dependency on it.
 */
interface LifecycleModule {
  registerReadinessCheck(check: {
    name: string
    critical?: boolean
    timeoutMs?: number
    description?: string
    check: () => Promise<void>
  }): unknown
}

/**
 * Whether a dynamically imported module has the `registerReadinessCheck` this integration calls.
 * @param value - The imported module namespace.
 * @returns `true` when it can register a readiness check.
 */
const isLifecycleModule = (value: unknown): value is LifecycleModule =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { registerReadinessCheck?: unknown }).registerReadinessCheck === 'function'

/**
 * Register the storage readiness check with the bonded process-lifecycle provider.
 *
 * @param resources - The probe this bond owns.
 * @param resources.ping - Resolves when the bucket answers, rejects when it does not.
 * @param loadModule - Optional dynamic importer override for testing absent peer handling.
 */
export function registerLifecycleIntegration(
  resources: { ping: () => Promise<void> },
  loadModule: () => Promise<unknown> = () => import(PROCESS_LIFECYCLE),
): void {
  void loadModule()
    .then((lifecycle: unknown) => {
      if (!isLifecycleModule(lifecycle)) return
      lifecycle.registerReadinessCheck({
        name: 'storage',
        // The metadata read is a billed request: a slow/failed bucket should be visible
        // but must not remove a serving instance from rotation.
        critical: false,
        timeoutMs: 2_000,
        description: 'Cloud Storage bucket answers a metadata request',
        check: resources.ping,
      })
    })
    .catch((_error) => {
      // @molecule/api-process-lifecycle is not installed — nothing to wire.
    })
}
