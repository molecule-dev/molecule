/**
 * Tests for the in-memory store: the shared store contract, plus isolation of
 * returned records from internal state.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { createMemoryEmailVerificationStore } from '../memory-store.js'
import { describeStoreContract, makeRecord, T0 } from './store-contract.js'

describeStoreContract('in-memory', async () => createMemoryEmailVerificationStore())

describe('in-memory store isolation', () => {
  it('keeps its own copy of an inserted record', async () => {
    const store = createMemoryEmailVerificationStore()
    const record = makeRecord()
    await store.insertAndSupersede(record)

    record.usedAt = T0
    record.email = 'mallory@example.com'

    await expect(store.findByTokenHash(record.tokenHash)).resolves.toMatchObject({
      usedAt: null,
      email: 'ada@example.com',
    })
  })

  it('returns copies that cannot change the stored record', async () => {
    const store = createMemoryEmailVerificationStore()
    const record = makeRecord()
    await store.insertAndSupersede(record)

    const found = await store.findByTokenHash(record.tokenHash)
    if (!found) throw new Error('record not found')
    found.supersededAt = T0

    await expect(store.consume(record.id, T0 + 1)).resolves.toBe(true)
  })

  it('keeps separate state per store', async () => {
    const first = createMemoryEmailVerificationStore()
    const second = createMemoryEmailVerificationStore()
    const record = makeRecord()
    await first.insertAndSupersede(record)

    await expect(second.findByTokenHash(record.tokenHash)).resolves.toBeNull()
  })
})
