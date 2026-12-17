/**
 * Type definitions for the directions core interface.
 *
 * @module
 */

/**
 * A point on Earth in WGS 84 decimal degrees.
 *
 * Note the order and names: `{ lat, lng }` — not `{ latitude, longitude }`,
 * `{ lat, lon }`, or a GeoJSON `[lng, lat]` array. Both values must be finite
 * numbers: `lat` from -90 to 90 and `lng` from -180 to 180.
 */
export interface GeoPoint {
  /** Latitude in decimal degrees, from -90 (south pole) to 90 (north pole). */
  lat: number
  /** Longitude in decimal degrees, from -180 to 180 (east of Greenwich is positive). */
  lng: number
}

/** How the route is travelled. Every bond supports all three. */
export type TravelMode = 'driving' | 'walking' | 'cycling'

/** One maneuver of a route leg ("Turn left onto Main Street"). */
export interface RouteStep {
  /** A human-readable instruction for the maneuver, in English. */
  instruction: string
  /** Distance from this maneuver to the next one, in meters. */
  distanceMeters: number
  /** Expected travel time from this maneuver to the next one, in seconds. */
  durationSeconds: number
  /** The name (or reference, e.g. `'I 80'`) of the road the step travels on; absent when unnamed. */
  name?: string
}

/** The part of a route between two consecutive points (origin, waypoints, destination). */
export interface RouteLeg {
  /** Distance of the leg, in meters. */
  distanceMeters: number
  /** Expected travel time of the leg, in seconds. */
  durationSeconds: number
  /** Turn-by-turn steps — present only when `steps: true` was requested. */
  steps?: RouteStep[]
}

/** One route from origin to destination. */
export interface Route {
  /** Total distance, in meters. */
  distanceMeters: number
  /** Total expected travel time, in seconds. */
  durationSeconds: number
  /**
   * The route's path as an encoded polyline at precision 5 (Google's format,
   * which most map libraries decode). Turn it into points with
   * `decodePolyline()`. Absent when the bond was configured not to return
   * geometry.
   */
  geometry?: string
  /** One leg per segment: `waypoints.length + 1` legs, in travel order. */
  legs: RouteLeg[]
}

/** Options for `getRoute()`. */
export interface DirectionsOptions {
  /** How the route is travelled. Defaults to `'driving'`. */
  mode?: TravelMode
  /**
   * Ask for alternative routes too. The provider may still return only one
   * route — alternatives do not exist for every trip. Defaults to `false`.
   */
  alternatives?: boolean
  /** Include turn-by-turn `steps` in every leg. Defaults to `false`. */
  steps?: boolean
  /**
   * Points the route must pass through, in order, between origin and
   * destination. Each one starts a new leg.
   */
  waypoints?: GeoPoint[]
}

/** Options for `getDistanceMatrix()`. */
export interface DistanceMatrixOptions {
  /** How the routes are travelled. Defaults to `'driving'`. */
  mode?: TravelMode
}

/**
 * Travel times and distances between every origin and every destination.
 *
 * Row `i` is `origins[i]` and column `j` is `destinations[j]`, so
 * `durationsSeconds[i][j]` is the travel time from origin `i` to destination
 * `j`. A cell is `null` when no route exists between that pair.
 */
export interface DistanceMatrixResult {
  /** Travel time in seconds, `[origin][destination]`; `null` where there is no route. */
  durationsSeconds: (number | null)[][]
  /** Travel distance in meters, `[origin][destination]`; `null` where there is no route. */
  distancesMeters: (number | null)[][]
}

/**
 * A routing provider. Bond packages (e.g. `@molecule/api-directions-mapbox`,
 * `@molecule/api-directions-osrm`) implement this interface.
 */
export interface DirectionsProvider {
  /** The provider's name (e.g. `'mapbox'`, `'osrm'`). */
  readonly name: string

  /**
   * Finds routes from `origin` to `destination`.
   *
   * @param origin - Where the route starts.
   * @param destination - Where the route ends.
   * @param options - Travel mode, alternatives, steps, and waypoints.
   * @returns The routes, best first; `[]` when no route exists between the points.
   */
  getRoute(origin: GeoPoint, destination: GeoPoint, options?: DirectionsOptions): Promise<Route[]>

  /**
   * Computes travel times and distances from every origin to every destination.
   * Optional — call it through the core's `getDistanceMatrix()`, which explains
   * when the bonded provider lacks it.
   *
   * @param origins - The starting points (matrix rows).
   * @param destinations - The end points (matrix columns).
   * @param options - Travel mode.
   * @returns The matrix; a cell is `null` when no route exists for that pair.
   */
  getDistanceMatrix?(
    origins: readonly GeoPoint[],
    destinations: readonly GeoPoint[],
    options?: DistanceMatrixOptions,
  ): Promise<DistanceMatrixResult>
}
