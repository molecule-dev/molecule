/**
 * File upload provider singleton.
 *
 * Bond packages call {@link setProvider} during application startup.
 * Application code calls {@link getProvider} or {@link createUploader} at runtime.
 *
 * @module
 */

import { bond, get as bondGet, isBonded } from '@molecule/app-bond'

import type {
  BondedHttpClientLike,
  FileUploadInstance,
  FileUploadOptions,
  FileUploadProvider,
} from './types.js'

/** Bond category key for the file upload provider. */
const BOND_TYPE = 'file-upload'

/** Bond category keys where an HTTP client may be registered (`@molecule/app-http` uses `'http-client'`). */
const HTTP_BOND_KEYS = ['http-client', 'http'] as const

/**
 * Checks whether a bonded value satisfies the minimal {@link BondedHttpClientLike}
 * contract (`request` or `post` method).
 *
 * @param value - Candidate bonded value.
 * @returns `true` if `value` is an HTTP-client-like object.
 */
function isBondedHttpClientLike(value: unknown): value is BondedHttpClientLike {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.request === 'function' || typeof candidate.post === 'function'
}

/**
 * Looks up a bonded HTTP client (`@molecule/app-http` registers under `'http-client'`;
 * custom setups may also register under `'http'`) from `@molecule/app-bond` without
 * introducing a hard package dependency on `@molecule/app-http`.
 *
 * @returns The bonded HTTP client if registered, otherwise `null`.
 */
export function getBondedHttpClient(): BondedHttpClientLike | null {
  for (const key of HTTP_BOND_KEYS) {
    const candidate = bondGet<unknown>(key)
    if (isBondedHttpClientLike(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * Registers a file upload provider as the active singleton. Called by bond
 * packages (e.g. `@molecule/app-file-upload-filepond`) during app startup.
 *
 * @param provider - The file upload provider implementation to bond.
 */
export function setProvider(provider: FileUploadProvider): void {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded file upload provider, throwing if none is configured.
 *
 * @returns The bonded file upload provider.
 * @throws {Error} If no file upload provider has been bonded.
 */
export function getProvider(): FileUploadProvider {
  const provider = bondGet<FileUploadProvider>(BOND_TYPE)
  if (!provider) {
    throw new Error(
      '@molecule/app-file-upload: No provider bonded. Call setProvider() with a file upload bond (e.g. @molecule/app-file-upload-filepond).',
    )
  }
  return provider
}

/**
 * Checks whether a file upload provider is currently bonded.
 *
 * @returns `true` if a file upload provider is bonded.
 */
export function hasProvider(): boolean {
  return isBonded(BOND_TYPE)
}

/**
 * Creates a new file upload instance using the bonded provider.
 *
 * @param options - Upload configuration including destination, validation, and events.
 * @returns A file upload instance for managing queued files and uploads.
 * @throws {Error} If no file upload provider has been bonded.
 */
export function createUploader<TResult = string>(
  options: FileUploadOptions<TResult>,
): FileUploadInstance<TResult> {
  return getProvider().createUploader(options)
}
