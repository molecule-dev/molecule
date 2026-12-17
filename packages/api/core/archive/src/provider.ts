/**
 * Archive bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-archive-zip`) export a `provider`; the application bonds it
 * with `setProvider()` at startup and calls `createArchive()`, `listArchive()` and
 * `extractArchive()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import { ArchiveError, quoteArchivePath } from './errors.js'
import { ArchiveLimitGuard, resolveArchiveExtractLimits } from './limits.js'
import { ArchivePathSet, normalizeArchivePath } from './paths.js'
import type {
  ArchiveCreateOptions,
  ArchiveEntry,
  ArchiveEntryInfo,
  ArchiveEntryInput,
  ArchiveExtractOptions,
  ArchiveProvider,
} from './types.js'

/** The bond category archive providers are registered under. */
export const BOND_TYPE = 'archive'
expectBond(BOND_TYPE)

/**
 * Registers an archive provider as the active singleton. Called once during application startup
 * with a bond package's `provider`.
 *
 * @param provider - The archive provider implementation to bond.
 */
export const setProvider = (provider: ArchiveProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded archive provider, or `undefined` when none is bonded.
 *
 * @returns The bonded archive provider, or `undefined`.
 */
export const getProvider = (): ArchiveProvider | undefined => {
  return bondGet<ArchiveProvider>(BOND_TYPE)
}

/**
 * Checks whether an archive provider is currently bonded.
 *
 * @returns `true` if an archive provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded archive provider, throwing if none is bonded.
 *
 * @returns The bonded archive provider.
 * @throws {Error} If no archive provider has been bonded.
 */
export const requireProvider = (): ArchiveProvider => {
  return bondRequire<ArchiveProvider>(BOND_TYPE)
}

/**
 * Re-checks what a provider returned against the same path and limit rules the provider must
 * already apply, so a faulty or third-party bond still cannot hand the application an unsafe
 * path, a collision, or more data than the limits allow.
 *
 * @param entries - The entries the provider returned.
 * @param options - The caller's extraction options.
 * @throws {ArchiveError} For the first entry that breaks a rule.
 */
const assertProviderOutput = (
  entries: readonly ArchiveEntryInfo[],
  options: ArchiveExtractOptions | undefined,
): void => {
  const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits(options))
  const paths = new ArchivePathSet()
  guard.checkEntryCount(entries.length)
  for (const entry of entries) {
    if (normalizeArchivePath(entry.path) !== entry.path) {
      throw new ArchiveError(
        'unsafe-path',
        `The archive provider returned the unnormalized path ${quoteArchivePath(entry.path)}.`,
        { entryPath: entry.path },
      )
    }
    paths.add(entry.path, entry.isDirectory)
    guard.addEntry(entry)
  }
}

/**
 * Builds an archive in memory with the bonded provider.
 *
 * @param entries - The entries to write, in order. A path ending in `/` (with empty data) is a
 *   directory entry.
 * @param options - Compression level (`0`–`9`, default `6`) and archive comment.
 * @returns The archive bytes (send them with the provider's `contentType`).
 * @throws {Error} If no archive provider has been bonded.
 * @throws {ArchiveError} For an unsafe or colliding path, or an entry that cannot be written.
 */
export const createArchive = async (
  entries: readonly ArchiveEntryInput[],
  options?: ArchiveCreateOptions,
): Promise<Uint8Array> => {
  return requireProvider().create(entries, options)
}

/**
 * Lists an untrusted archive's entries with the bonded provider, without decompressing them.
 *
 * @param archive - The archive bytes.
 * @param options - Limits; every omitted limit takes its safe default.
 * @returns The entries, in archive order, without their contents.
 * @throws {Error} If no archive provider has been bonded.
 * @throws {RangeError} For an invalid limit value.
 * @throws {ArchiveError} For an unsafe, malformed or over-limit archive.
 */
export const listArchive = async (
  archive: Uint8Array,
  options?: ArchiveExtractOptions,
): Promise<ArchiveEntryInfo[]> => {
  const provider = requireProvider()
  resolveArchiveExtractLimits(options)
  const entries = await provider.list(archive, options)
  assertProviderOutput(entries, options)
  return entries
}

/**
 * Extracts an untrusted archive into memory with the bonded provider: paths validated, limits
 * enforced, sizes and checksums verified.
 *
 * @param archive - The archive bytes.
 * @param options - Limits; every omitted limit takes its safe default.
 * @returns The entries, in archive order, with their contents.
 * @throws {Error} If no archive provider has been bonded.
 * @throws {RangeError} For an invalid limit value.
 * @throws {ArchiveError} For an unsafe, malformed, corrupt or over-limit archive.
 */
export const extractArchive = async (
  archive: Uint8Array,
  options?: ArchiveExtractOptions,
): Promise<ArchiveEntry[]> => {
  const provider = requireProvider()
  resolveArchiveExtractLimits(options)
  const entries = await provider.extract(archive, options)
  assertProviderOutput(entries, options)
  for (const entry of entries) {
    if (entry.data.byteLength !== entry.size) {
      throw new ArchiveError(
        'size-mismatch',
        `${quoteArchivePath(entry.path)} decompressed to ${entry.data.byteLength} bytes, not the ${entry.size} it declares. The archive is damaged; create it again and retry.`,
        { entryPath: entry.path },
      )
    }
  }
  return entries
}
