/**
 * Tests for the shared email-marketing errors.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { MarketingContactNotFoundError } from '../index.js'

describe('MarketingContactNotFoundError', () => {
  it('is an Error carrying the operation and list', () => {
    const error = new MarketingContactNotFoundError('addTags', 'a1b2c3d4e5')

    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(MarketingContactNotFoundError)
    expect(error.name).toBe('MarketingContactNotFoundError')
    expect(error.operation).toBe('addTags')
    expect(error.listId).toBe('a1b2c3d4e5')
    expect(error.message).toBe(
      'addTags: no marketing contact has that email in list a1b2c3d4e5. ' +
        'Create the contact with upsertContact() first.',
    )
  })

  it('leaves the list out of the message when none was named', () => {
    const error = new MarketingContactNotFoundError('sendEvent')

    expect(error.listId).toBeUndefined()
    expect(error.message).toBe(
      'sendEvent: no marketing contact has that email. Create the contact with upsertContact() first.',
    )
  })

  it('is not tagged as an HTTP error, so API middleware answers with its generic 500', () => {
    const error = new MarketingContactNotFoundError('addTags')

    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })
})
