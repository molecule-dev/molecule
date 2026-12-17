/**
 * The package entry point exposes the documented API and registers the
 * bond's secrets with the runtime registry on import.
 */
import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as ga4 from '../index.js'

describe('@molecule/api-analytics-ga4 entry point', () => {
  it('exports the provider, the raw client, the normalizers and the error classes', () => {
    expect(typeof ga4.createProvider).toBe('function')
    expect(typeof ga4.provider.track).toBe('function')
    expect(typeof ga4.getClient).toBe('function')
    expect(typeof ga4.resolveGa4Connection).toBe('function')
    expect(typeof ga4.normalizeGa4EventName).toBe('function')
    expect(typeof ga4.normalizeGa4Params).toBe('function')
    expect(typeof ga4.normalizeGa4UserProperties).toBe('function')
    expect(typeof ga4.toGa4ClientId).toBe('function')
    expect(new ga4.Ga4ApiError(500, undefined, '')).toBeInstanceOf(Error)
    expect(new ga4.Ga4ValidationError([{}])).toBeInstanceOf(Error)
  })

  it('exports the protocol limits', () => {
    expect(ga4.GA4_DEFAULT_BASE_URL).toBe('https://www.google-analytics.com')
    expect(ga4.GA4_MAX_EVENTS_PER_REQUEST).toBe(25)
    expect(ga4.GA4_MAX_BODY_BYTES).toBe(130_000)
    expect(ga4.GA4_MAX_PARAM_VALUE_LENGTH).toBe(100)
    expect(ga4.GA4_MAX_USER_PROPERTIES).toBe(25)
  })

  it('registers GA4_MEASUREMENT_ID and GA4_API_SECRET as required, GA4_BASE_URL as optional', () => {
    expect(ga4.analyticsGa4SecretDefinitions.map(({ key }) => key)).toEqual([
      'GA4_MEASUREMENT_ID',
      'GA4_API_SECRET',
      'GA4_BASE_URL',
    ])
    expect(getSecretDefinition('GA4_MEASUREMENT_ID')).toMatchObject({
      required: true,
      example: 'G-XXXXXXXXXX',
    })
    expect(getSecretDefinition('GA4_API_SECRET')).toMatchObject({ required: true })
    expect(getSecretDefinition('GA4_BASE_URL')).toMatchObject({
      required: false,
      example: 'https://region1.google-analytics.com',
    })
  })
})
