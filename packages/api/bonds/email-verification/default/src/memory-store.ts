/**
 * In-memory {@link EmailVerificationStore} for development, tests and
 * single-process apps.
 *
 * @module
 */

import type { EmailVerificationPurpose } from '@molecule/api-email-verification'

import type { EmailVerificationStore, StoredEmailVerification } from './types.js'

/**
 * Whether a record is still pending (neither used nor superseded).
 *
 * @param record - The record.
 * @returns `true` while the record can still be consumed (expiry aside).
 */
const isPending = (record: StoredEmailVerification): boolean =>
  record.usedAt === null && record.supersededAt === null

/**
 * Whether `a` was issued after `b`: later `createdAt`, ties broken by the greater id.
 *
 * @param a - The candidate newer record.
 * @param b - The reference record.
 * @returns `true` if `a` is newer than `b`.
 */
const isNewer = (a: StoredEmailVerification, b: StoredEmailVerification): boolean =>
  a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)

/**
 * Creates an in-memory email verification store. Every operation runs
 * synchronously inside one call, so each is atomic within the process.
 * Records live only as long as the process and are not shared between
 * instances: use the database store (the provider's default once
 * `@molecule/api-database` is bonded) for anything multi-instance.
 *
 * @returns A new, empty in-memory store.
 */
export function createMemoryEmailVerificationStore(): EmailVerificationStore {
  const byId = new Map<string, StoredEmailVerification>()
  const idByHash = new Map<string, string>()

  const remove = (record: StoredEmailVerification): void => {
    byId.delete(record.id)
    idByHash.delete(record.tokenHash)
  }

  const matches = (
    record: StoredEmailVerification,
    userId: string,
    purpose: EmailVerificationPurpose | undefined,
  ): boolean => record.userId === userId && (purpose === undefined || record.purpose === purpose)

  return {
    async insertAndSupersede(record: StoredEmailVerification): Promise<void> {
      if (byId.has(record.id) || idByHash.has(record.tokenHash)) {
        throw new Error('Email verification record already exists (duplicate id or token hash).')
      }
      for (const existing of byId.values()) {
        if (isPending(existing) && matches(existing, record.userId, record.purpose)) {
          existing.supersededAt = record.createdAt
        }
      }
      byId.set(record.id, { ...record })
      idByHash.set(record.tokenHash, record.id)
    },

    async findByTokenHash(tokenHash: string): Promise<StoredEmailVerification | null> {
      const id = idByHash.get(tokenHash)
      const record = id === undefined ? undefined : byId.get(id)
      return record ? { ...record } : null
    },

    async hasNewerPending(record: StoredEmailVerification): Promise<boolean> {
      for (const other of byId.values()) {
        if (
          other.id !== record.id &&
          isPending(other) &&
          matches(other, record.userId, record.purpose) &&
          isNewer(other, record)
        ) {
          return true
        }
      }
      return false
    },

    async consume(id: string, now: number): Promise<boolean> {
      const record = byId.get(id)
      if (!record || !isPending(record) || record.expiresAt <= now) return false
      record.usedAt = now
      return true
    },

    async markSuperseded(id: string, now: number): Promise<void> {
      const record = byId.get(id)
      if (record && isPending(record)) record.supersededAt = now
    },

    async deleteForUser(
      userId: string,
      purpose: EmailVerificationPurpose | undefined,
      now: number,
    ): Promise<number> {
      let redeemable = 0
      for (const record of [...byId.values()]) {
        if (!matches(record, userId, purpose)) continue
        if (isPending(record) && record.expiresAt > now) redeemable += 1
        remove(record)
      }
      return redeemable
    },

    async deleteExpired(now: number): Promise<number> {
      let deleted = 0
      for (const record of [...byId.values()]) {
        if (record.expiresAt <= now) {
          remove(record)
          deleted += 1
        }
      }
      return deleted
    },
  }
}
