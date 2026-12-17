/**
 * Directions bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-directions-mapbox`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * routes with `getRoute()` / `getDistanceMatrix()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  DirectionsOptions,
  DirectionsProvider,
  DistanceMatrixOptions,
  DistanceMatrixResult,
  GeoPoint,
  Route,
} from './types.js'
import {
  assertDirectionsOptions,
  assertDistanceMatrixOptions,
  assertGeoPoint,
  assertGeoPoints,
} from './validation.js'

/** The bond category directions providers are registered under. */
export const BOND_TYPE = 'directions'
expectBond(BOND_TYPE)

/**
 * Registers a directions provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The directions provider implementation to bond.
 */
export const setProvider = (provider: DirectionsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded directions provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or `getRoute()`) on paths that must route.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): DirectionsProvider | undefined => {
  return bondGet<DirectionsProvider>(BOND_TYPE)
}

/**
 * Checks whether a directions provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded directions provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no directions provider has been bonded.
 */
export const requireProvider = (): DirectionsProvider => {
  return bondRequire<DirectionsProvider>(BOND_TYPE)
}

/**
 * Finds routes from `origin` to `destination` with the bonded provider.
 *
 * The input is validated first, so every provider refuses a bad point or
 * option with the same 400 error (`directions.error.invalidPoint` /
 * `directions.error.invalidOptions`) before any request is made.
 *
 * @param origin - Where the route starts.
 * @param destination - Where the route ends.
 * @param options - Travel mode (default `'driving'`), alternatives, steps, and waypoints.
 * @returns The routes, best first; `[]` when no route exists between the points.
 * @throws {TypeError | RangeError} When a point or option is invalid (tagged 400).
 * @throws {Error} If no directions provider has been bonded, or the provider failed.
 */
export const getRoute = async (
  origin: GeoPoint,
  destination: GeoPoint,
  options?: DirectionsOptions,
): Promise<Route[]> => {
  assertGeoPoint(origin, 'origin')
  assertGeoPoint(destination, 'destination')
  assertDirectionsOptions(options)
  return requireProvider().getRoute(origin, destination, options)
}

/**
 * Computes travel times and distances from every origin to every destination
 * with the bonded provider. Row `i` is `origins[i]`, column `j` is
 * `destinations[j]`, and a cell is `null` when no route exists for that pair.
 *
 * With no origins or no destinations the matrix is empty and the provider is
 * not called.
 *
 * @param origins - The starting points (matrix rows).
 * @param destinations - The end points (matrix columns).
 * @param options - Travel mode (default `'driving'`).
 * @returns The matrix.
 * @throws {TypeError | RangeError} When a point or option is invalid (tagged 400).
 * @throws {Error} If no directions provider has been bonded, the bonded provider
 *   has no distance matrix, or the provider failed.
 */
export const getDistanceMatrix = async (
  origins: readonly GeoPoint[],
  destinations: readonly GeoPoint[],
  options?: DistanceMatrixOptions,
): Promise<DistanceMatrixResult> => {
  assertGeoPoints(origins, 'origins')
  assertGeoPoints(destinations, 'destinations')
  assertDistanceMatrixOptions(options)
  const provider = requireProvider()
  if (!provider.getDistanceMatrix) {
    throw new Error(
      `The bonded directions provider '${provider.name}' has no distance matrix. Bond one that ` +
        'does (@molecule/api-directions-mapbox or @molecule/api-directions-osrm), or call ' +
        'getRoute() for each pair you need.',
    )
  }
  if (origins.length === 0 || destinations.length === 0) {
    return {
      durationsSeconds: origins.map(() => []),
      distancesMeters: origins.map(() => []),
    }
  }
  return provider.getDistanceMatrix(origins, destinations, options)
}
