/**
 * The ZIP archive provider.
 *
 * @module
 */

import type { ArchiveProvider } from '@molecule/api-archive'

import { extract, list } from './reader.js'
import { create } from './writer.js'

/** MIME type of a ZIP archive. */
export const ZIP_CONTENT_TYPE = 'application/zip'

/** File extension of a ZIP archive, without the leading dot. */
export const ZIP_EXTENSION = 'zip'

/**
 * The ZIP provider: bond it with `setProvider(provider)` from `@molecule/api-archive`.
 */
export const provider: ArchiveProvider = {
  name: 'zip',
  contentType: ZIP_CONTENT_TYPE,
  extension: ZIP_EXTENSION,
  create,
  list,
  extract,
}
