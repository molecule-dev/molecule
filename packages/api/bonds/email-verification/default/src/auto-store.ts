/**
 * The provider's default store: the bonded `@molecule/api-database` pool once
 * one is bonded, process memory until then.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import type { EmailVerificationPurpose } from '@molecule/api-email-verification'

import { createDatabaseEmailVerificationStore } from './database-store.js'
import { createMemoryEmailVerificationStore } from './memory-store.js'
import { importDatabaseIfInstalled } from './optional-database.js'
import type {
  DatabaseEmailVerificationStoreOptions,
  EmailVerificationStore,
  StoredEmailVerification,
} from './types.js'

/**
 * Reports whether `@molecule/api-database` is installed and has a pool bonded.
 *
 * @returns `true` if the database store can be used.
 */
async function isDatabaseBonded(): Promise<boolean> {
  const database = await importDatabaseIfInstalled()
  return database?.hasPool() ?? false
}

/**
 * Creates a store that uses the bonded `@molecule/api-database` pool as soon
 * as one is bonded — checked on every call until then, and never switched back
 * — and process memory before that. Bond the database at startup, before the
 * first token is issued: tokens issued into memory are not visible to the
 * database store.
 *
 * Under `NODE_ENV=production` the first call that falls back to memory logs a
 * warning, because memory does not survive restarts or span instances. Pass
 * `createMemoryEmailVerificationStore()` as the provider's `store` to choose
 * memory on purpose.
 *
 * @param options - Options for the database store (the table name).
 * @returns The auto-selecting store.
 * @throws {Error} If `options.table` is not a plain SQL identifier.
 */
export function createAutoEmailVerificationStore(
  options: DatabaseEmailVerificationStoreOptions = {},
): EmailVerificationStore {
  const database = createDatabaseEmailVerificationStore(options)
  const memory = createMemoryEmailVerificationStore()
  let usingDatabase = false
  let warned = false

  const resolve = async (): Promise<EmailVerificationStore> => {
    if (usingDatabase) return database
    if (await isDatabaseBonded()) {
      usingDatabase = true
      return database
    }
    if (!warned && process.env.NODE_ENV === 'production') {
      warned = true
      getLogger().warn(
        '@molecule/api-email-verification-default: no @molecule/api-database pool is bonded, so verification tokens are kept in process memory — they are lost on restart and not shared between instances. Bond a database before issuing tokens, or pass createMemoryEmailVerificationStore() as `store` to use memory on purpose.',
      )
    }
    return memory
  }

  return {
    async insertAndSupersede(record: StoredEmailVerification): Promise<void> {
      return (await resolve()).insertAndSupersede(record)
    },
    async findByTokenHash(tokenHash: string): Promise<StoredEmailVerification | null> {
      return (await resolve()).findByTokenHash(tokenHash)
    },
    async hasNewerPending(record: StoredEmailVerification): Promise<boolean> {
      return (await resolve()).hasNewerPending(record)
    },
    async consume(id: string, now: number): Promise<boolean> {
      return (await resolve()).consume(id, now)
    },
    async markSuperseded(id: string, now: number): Promise<void> {
      return (await resolve()).markSuperseded(id, now)
    },
    async deleteForUser(
      userId: string,
      purpose: EmailVerificationPurpose | undefined,
      now: number,
    ): Promise<number> {
      return (await resolve()).deleteForUser(userId, purpose, now)
    },
    async deleteExpired(now: number): Promise<number> {
      return (await resolve()).deleteExpired(now)
    },
  }
}
