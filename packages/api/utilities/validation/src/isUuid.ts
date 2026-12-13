/**
 * Basic regex for determining whether or not a value is a valid RFC 4122 / RFC 9562
 * UUID string (versions 1–8, plus nil and max UUIDs).
 *
 * Accepts `unknown` and acts as a TypeScript type guard (`value is string`) so
 * untrusted route params, query values, and JSON fields can be validated directly
 * without an upfront `typeof` check.
 *
 * @param uuid - The value to check.
 * @returns `true` if `uuid` is a valid UUID string.
 */
export const isUuid = (uuid: unknown): uuid is string =>
  typeof uuid === 'string' &&
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(
    uuid,
  )
