import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'

describe('package barrel', () => {
  it('re-exports the provider, factory, error, constants and secret definitions', () => {
    expect(barrel.provider.name).toBe('replicate')
    expect(typeof barrel.createProvider).toBe('function')
    expect(typeof barrel.ReplicateImageError).toBe('function')
    expect(barrel.REPLICATE_DEFAULT_BASE_URL).toBe('https://api.replicate.com/v1')
    expect(barrel.REPLICATE_DEFAULT_IMAGE_MODEL).toBe('black-forest-labs/flux-schnell')
    expect(barrel.aiImageGenerationReplicateSecretDefinitions).toHaveLength(3)
  })

  it('contains only `export *` statements besides its module JSDoc', () => {
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const code = source
      .replace(/\/\*\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

    expect(code.length).toBeGreaterThan(0)
    for (const line of code) expect(line).toMatch(/^export \* from '\.\/[\w-]+\.js'$/)
  })
})

describe('secret definitions', () => {
  it('registers every definition with the runtime secrets registry', () => {
    for (const definition of barrel.aiImageGenerationReplicateSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })

  it('requires only the API token', () => {
    const byKey = Object.fromEntries(
      barrel.aiImageGenerationReplicateSecretDefinitions.map((d) => [d.key, d]),
    )
    expect(Object.keys(byKey)).toEqual([
      'REPLICATE_API_TOKEN',
      'REPLICATE_IMAGE_MODEL',
      'REPLICATE_BASE_URL',
    ])
    expect(byKey.REPLICATE_API_TOKEN.required).toBe(true)
    expect(byKey.REPLICATE_IMAGE_MODEL.required).toBe(false)
    expect(byKey.REPLICATE_BASE_URL.required).toBe(false)
  })

  it('uses the "<Label> — <instructions>" description format with a help URL and example', () => {
    for (const definition of barrel.aiImageGenerationReplicateSecretDefinitions) {
      expect(definition.description).toMatch(/^Replicate [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/replicate\.com\//)
      expect(definition.example).toBeTruthy()
    }
  })
})
