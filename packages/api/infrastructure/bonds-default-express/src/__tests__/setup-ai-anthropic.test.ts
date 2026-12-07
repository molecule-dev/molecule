/**
 * The Anthropic chat bond is the default chat provider of `@molecule/api-ai`,
 * the way the OpenAI one is.
 *
 * The helper registers it through `@molecule/api-ai` itself. A named bond on
 * its own is returned by `getProvider()` but is no default provider for
 * `validateBonds()`, which wants one for the chat category.
 */
import { beforeEach, describe, expect, it } from 'vitest'

import { getProvider, getProviderByName, hasProvider, requireProvider } from '@molecule/api-ai'
import { reset, validateBonds } from '@molecule/api-bond'

import { setupAiAnthropic } from '../setup.js'

/** The bond types `validateBonds()` reports, or none when it passes. */
const reportedTypes = (): string[] => {
  try {
    validateBonds()
    return []
  } catch (error) {
    const lists = String((error as Error).message).matchAll(/providers: ([a-z-]+(?:, [a-z-]+)*)/g)
    return [...lists].flatMap((match) => match[1].split(', '))
  }
}

beforeEach(() => reset())

describe('setupAiAnthropic', () => {
  it('is the provider every accessor of the chat package returns', async () => {
    await setupAiAnthropic()
    const bonded = getProviderByName('anthropic')
    expect(bonded).toBeDefined()
    expect(getProvider()).toBe(bonded)
    expect(requireProvider()).toBe(bonded)
    expect(hasProvider()).toBe(true)
  })

  it('satisfies validateBonds(), which wants a default provider for the chat category', async () => {
    await setupAiAnthropic()
    expect(reportedTypes()).not.toContain('ai')
  })
})
