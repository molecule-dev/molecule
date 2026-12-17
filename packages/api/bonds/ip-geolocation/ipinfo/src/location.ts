/**
 * Maps an IPinfo record to the core `IpGeoLocation`.
 *
 * @module
 */

import type { IpGeoLocation } from '@molecule/api-ip-geolocation'
import { normalizeGeoFields } from '@molecule/api-ip-geolocation'

import { isRecord } from './util.js'

/** IPinfo's `org` field: the ASN, a space, then the network operator (`'AS15169 Google LLC'`). */
const ORG_WITH_ASN = /^\s*(AS\d+)\s+(.+)$/i

/**
 * Maps an IPinfo record to an `IpGeoLocation`.
 *
 * IPinfo fields map as `country` → `countryCode` (plus the English `country`
 * name), `region` → `region`, `city` → `city`, `postal` → `postalCode`,
 * `loc` (`'lat,lng'`) → `latitude` / `longitude`, `timezone` → `timezone`,
 * and `org` (`'AS15169 Google LLC'`) → `asn` + `org` — or the `asn` object
 * (`{ asn, name }`) on plans that return one. Every value is validated with
 * the core's `normalizeGeoFields()`; a field IPinfo left out or sent
 * malformed is absent. A `{ bogon: true }` record maps to `{ ip, isBogon: true }`.
 *
 * @param ip - The canonical address that was looked up (reported as `ip`).
 * @param record - IPinfo's JSON record for it.
 * @returns The location, with `isBogon` always set.
 */
export const toIpGeoLocation = (ip: string, record: Record<string, unknown>): IpGeoLocation => {
  if (record.bogon === true) return { ip, isBogon: true }

  const [latitude, longitude] = typeof record.loc === 'string' ? record.loc.split(',') : []
  const asnDetails = isRecord(record.asn) ? record.asn : undefined
  const orgMatch = typeof record.org === 'string' ? ORG_WITH_ASN.exec(record.org) : null

  return {
    ip,
    ...normalizeGeoFields({
      countryCode: record.country,
      region: record.region,
      city: record.city,
      postalCode: record.postal,
      latitude,
      longitude,
      timezone: record.timezone,
      asn: asnDetails?.asn ?? orgMatch?.[1],
      org: asnDetails?.name ?? (orgMatch ? orgMatch[2] : record.org),
    }),
    isBogon: false,
  }
}
