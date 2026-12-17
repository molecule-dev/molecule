/**
 * Tests for the directions bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as directions from '../index.js'
import {
  BOND_TYPE,
  getDistanceMatrix,
  getProvider,
  getRoute,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { DirectionsProvider, DistanceMatrixResult, Route } from '../types.js'

const origin = { lat: 37.7749, lng: -122.4194 }
const destination = { lat: 37.6213, lng: -122.379 }

const route: Route = {
  distanceMeters: 21_000,
  durationSeconds: 1_200,
  geometry: '_p~iF~ps|U',
  legs: [{ distanceMeters: 21_000, durationSeconds: 1_200 }],
}

const matrix: DistanceMatrixResult = {
  durationsSeconds: [[600, null]],
  distancesMeters: [[5_000, null]],
}

/**
 * Builds a provider with a route and a matrix.
 * @param overrides - Members to replace.
 * @returns The mock provider.
 */
const createMockProvider = (overrides: Partial<DirectionsProvider> = {}): DirectionsProvider => ({
  name: 'mock',
  getRoute: vi.fn<DirectionsProvider['getRoute']>(async () => [route]),
  getDistanceMatrix: vi.fn<NonNullable<DirectionsProvider['getDistanceMatrix']>>(
    async () => matrix,
  ),
  ...overrides,
})

describe('@molecule/api-directions provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'directions' bond type", () => {
    expect(BOND_TYPE).toBe('directions')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('re-exports the accessors and helpers from the package entry point', () => {
    expect(directions.setProvider).toBe(setProvider)
    expect(directions.getRoute).toBe(getRoute)
    expect(directions.getDistanceMatrix).toBe(getDistanceMatrix)
    expect(typeof directions.decodePolyline).toBe('function')
    expect(typeof directions.assertGeoPoint).toBe('function')
  })

  it('declares the bond as expected, so startup validation names it when missing', () => {
    expect(() => validateBonds()).toThrow(/Missing required bond providers: .*directions/)
    setProvider(createMockProvider())
    expect(() => validateBonds()).not.toThrow()
  })

  it('reports whether a provider is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeUndefined()
    expect(() => requireProvider()).toThrow()

    const provider = createMockProvider()
    setProvider(provider)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(requireProvider()).toBe(provider)
  })
})

describe('getRoute()', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('delegates to the bonded provider with the arguments as given', async () => {
    const provider = createMockProvider()
    setProvider(provider)
    const options = {
      mode: 'cycling' as const,
      steps: true,
      waypoints: [{ lat: 37.7, lng: -122.4 }],
    }

    await expect(getRoute(origin, destination, options)).resolves.toEqual([route])
    expect(provider.getRoute).toHaveBeenCalledWith(origin, destination, options)
  })

  it('rejects when no provider is bonded', async () => {
    await expect(getRoute(origin, destination)).rejects.toThrow()
  })

  it('refuses invalid input with a 400 before calling the provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(getRoute({ lat: 91, lng: 0 }, destination)).rejects.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.invalidPoint',
      message: 'origin.lat must be from -90 to 90 — lat and lng may be swapped.',
    })
    await expect(getRoute(origin, { lat: 0, lng: Number.NaN })).rejects.toThrow(
      'destination.lng must be a finite number.',
    )
    await expect(
      getRoute(origin, destination, { mode: 'transit' as 'driving' }),
    ).rejects.toMatchObject({ errorKey: 'directions.error.invalidOptions' })
    expect(provider.getRoute).not.toHaveBeenCalled()
  })

  it('validates input even when no provider is bonded', async () => {
    await expect(getRoute([1, 2] as unknown as typeof origin, destination)).rejects.toMatchObject({
      statusCode: 400,
    })
  })
})

describe('getDistanceMatrix()', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('delegates to the bonded provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(
      getDistanceMatrix([origin], [destination, origin], { mode: 'walking' }),
    ).resolves.toBe(matrix)
    expect(provider.getDistanceMatrix).toHaveBeenCalledWith([origin], [destination, origin], {
      mode: 'walking',
    })
  })

  it('returns an empty matrix without a request when a side is empty', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(getDistanceMatrix([], [destination])).resolves.toEqual({
      durationsSeconds: [],
      distancesMeters: [],
    })
    await expect(getDistanceMatrix([origin, destination], [])).resolves.toEqual({
      durationsSeconds: [[], []],
      distancesMeters: [[], []],
    })
    expect(provider.getDistanceMatrix).not.toHaveBeenCalled()
  })

  it('names the provider when it has no distance matrix', async () => {
    setProvider(createMockProvider({ name: 'routes-only', getDistanceMatrix: undefined }))

    await expect(getDistanceMatrix([origin], [destination])).rejects.toThrow(
      /'routes-only' has no distance matrix/,
    )
  })

  it('refuses invalid points with a 400 naming the entry', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(
      getDistanceMatrix([origin], [destination, { lat: 0, lng: 200 }]),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'destinations[1].lng must be from -180 to 180.',
    })
    await expect(
      getDistanceMatrix([origin], [destination], { mode: 'boat' as 'driving' }),
    ).rejects.toMatchObject({ errorKey: 'directions.error.invalidOptions' })
    expect(provider.getDistanceMatrix).not.toHaveBeenCalled()
  })
})
