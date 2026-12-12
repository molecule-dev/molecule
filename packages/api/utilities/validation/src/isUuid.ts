/**
 * Basic regex for determining whether or not a string is a valid RFC 4122 / RFC 9562
 * UUID (versions 1–8, plus nil and max UUIDs).
 * @param uuid - The uuid.
 * @returns Whether uuid.
 */
export const isUuid = (uuid: string): boolean =>
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(
    uuid,
  )
