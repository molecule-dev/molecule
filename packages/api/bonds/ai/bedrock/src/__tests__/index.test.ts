/**
 * Tests for the package barrel and its self-registered secrets.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as bedrock from '../index.js'

describe('@molecule/api-ai-bedrock barrel', () => {
  it('exports the provider, factory, errors and defaults', () => {
    expect(bedrock.provider.name).toBe('bedrock')
    expect(bedrock.provider).toBeInstanceOf(bedrock.BedrockAIProvider)
    expect(bedrock.createProvider({ region: 'us-west-2' })).toBeInstanceOf(
      bedrock.BedrockAIProvider,
    )
    expect(new bedrock.BedrockApiError(400, 'ValidationException', undefined, '')).toBeInstanceOf(
      Error,
    )
    expect(new bedrock.BedrockEventStreamError('x').name).toBe('BedrockEventStreamError')
    expect(bedrock.BEDROCK_DEFAULT_BASE_URL).toBe('https://bedrock-runtime.us-east-1.amazonaws.com')
    expect(bedrock.BEDROCK_DEFAULT_REGION).toBe('us-east-1')
    expect(bedrock.BEDROCK_SIGNING_SERVICE).toBe('bedrock')
    expect(typeof bedrock.signAwsRequest).toBe('function')
    expect(typeof bedrock.EventStreamDecoder).toBe('function')
  })

  it('registers its secret definitions on import', () => {
    const keys = bedrock.aiBedrockSecretDefinitions.map((definition) => definition.key)
    expect(keys).toEqual([
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_REGION',
      'AWS_SESSION_TOKEN',
      'BEDROCK_REGION',
      'BEDROCK_MODEL',
      'BEDROCK_BASE_URL',
    ])
    for (const key of keys) expect(getSecretDefinition(key)).toBeDefined()
    expect(getSecretDefinition('AWS_ACCESS_KEY_ID')?.required).toBe(true)
    expect(getSecretDefinition('AWS_SECRET_ACCESS_KEY')?.required).toBe(true)
    expect(getSecretDefinition('AWS_SESSION_TOKEN')?.required).toBe(false)
    expect(getSecretDefinition('AWS_REGION')?.default).toBe('us-east-1')
    for (const definition of bedrock.aiBedrockSecretDefinitions) {
      expect(definition.description).toMatch(/^[A-Z][^—]+ — \S/)
    }
  })
})
