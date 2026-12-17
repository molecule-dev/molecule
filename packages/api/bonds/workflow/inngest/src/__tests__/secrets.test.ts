/**
 * Tests for the Inngest secret definitions and their self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import { workflowInngestSecretDefinitions } from '../secrets.js'

describe('workflowInngestSecretDefinitions', () => {
  it('declares the event key and signing key as required and the rest as optional', () => {
    const required = Object.fromEntries(
      workflowInngestSecretDefinitions.map((definition) => [definition.key, definition.required]),
    )

    expect(required).toEqual({
      INNGEST_EVENT_KEY: true,
      INNGEST_SIGNING_KEY: true,
      INNGEST_SIGNING_KEY_FALLBACK: false,
      INNGEST_ENV: false,
      INNGEST_EVENT_BASE_URL: false,
      INNGEST_API_BASE_URL: false,
    })
  })

  it('follows the "<Label> — <instructions>" formula with an https help URL and an example', () => {
    for (const definition of workflowInngestSecretDefinitions) {
      expect(definition.description).toMatch(/^Inngest [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers every definition with the secrets registry on import', () => {
    for (const definition of workflowInngestSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })

  it('is re-exported from the package barrel with the public API', () => {
    expect(barrel.workflowInngestSecretDefinitions).toBe(workflowInngestSecretDefinitions)
    for (const name of [
      'provider',
      'createProvider',
      'setWorkflowStore',
      'getWorkflowEventNames',
      'sendInngestEvents',
      'getInngestEvent',
      'listInngestEventRuns',
      'getInngestRun',
      'verifyInngestSignature',
      'createInngestSignature',
      'InngestApiError',
      'InngestSignatureError',
      'InngestWorkflowDispatchError',
    ] as const) {
      expect(barrel[name]).toBeDefined()
    }
    expect(barrel.INNGEST_DEFAULT_EVENT_BASE_URL).toBe('https://inn.gs')
    expect(barrel.INNGEST_DEFAULT_API_BASE_URL).toBe('https://api.inngest.com')
  })
})
