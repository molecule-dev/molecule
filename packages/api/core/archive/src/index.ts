/**
 * Archive core interface for molecule.dev.
 *
 * Creates archives (ZIP and similar) in memory, and lists or extracts UNTRUSTED ones safely:
 * every entry path is validated against Zip Slip, every archive against Zip Bomb limits, and
 * every extracted entry against its checksum. Bond a concrete provider such as
 * `@molecule/api-archive-zip` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import { createArchive, extractArchive, getProvider, setProvider } from '@molecule/api-archive'
 * import { provider } from '@molecule/api-archive-zip'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Build an export: paths are relative and '/'-separated.
 * const zip = await createArchive([
 *   { path: 'export/users.csv', data: 'id,name\n1,Ada\n', modifiedAt: new Date() },
 *   { path: 'export/photo.jpg', data: new Uint8Array([0xff, 0xd8]), compress: false },
 * ])
 * const archiveProvider = getProvider()
 * // res.setHeader('Content-Type', archiveProvider?.contentType ?? 'application/zip')
 * // res.setHeader('Content-Disposition', `attachment; filename="export.${archiveProvider?.extension ?? 'zip'}"`)
 *
 * // Read an upload: limits default to 1000 entries / 50 MiB per file / 200 MiB total.
 * const entries = await extractArchive(zip, { maxEntries: 100 })
 * for (const entry of entries) {
 *   if (entry.isDirectory) continue
 *   // entry.path is normalized and safe to join under a destination directory.
 *   console.log(entry.path, entry.size)
 * }
 * ```
 * @remarks
 * - **Every archive from a user is hostile until extracted by this API.** Never hand an uploaded
 *   archive to `unzip`, `tar` or a second library, and never join a path you read from its raw
 *   bytes: use the `path` of the entries `extractArchive()` returns. Each one is normalized
 *   (`/`-separated, no `.`/`..`, no leading `/`, no trailing `/`) and has passed the Zip Slip
 *   checks, so `path.join(destination, entry.path)` stays inside `destination`.
 * - **Refusals throw `ArchiveError`, tagged for the API's error responder.** It carries `code`
 *   (`unsafe-path`, `duplicate-path`, `unsafe-entry-type`, `too-many-entries`, `entry-too-large`,
 *   `archive-too-large`, `compression-ratio-exceeded`, `size-mismatch`, `crc-mismatch`,
 *   `corrupt`, `unsupported`, …), `statusCode` (400; 413 for a limit; 415 for an unsupported
 *   feature) and `errorKey` (`archive.error.<camelCaseCode>`), so letting it propagate answers
 *   the upload with a 4xx and a plain message. Never catch it to continue with a partial result.
 * - **Limits cannot be switched off.** Raise one for a route that needs it (`maxEntries`,
 *   `maxEntryUncompressedBytes`, `maxTotalUncompressedBytes`, `maxCompressionRatio`), but each
 *   must be a finite positive number; an invalid value throws `RangeError`. The ratio limit
 *   skips entries of at most `ARCHIVE_RATIO_GRACE_BYTES` (100 KiB).
 * - **`listArchive()` does not decompress**, so it cannot catch a lying size or a bad checksum;
 *   `extractArchive()` does both. Use `listArchive()` to show or pre-check contents, never as
 *   proof that the archive is intact.
 * - **Everything happens in memory.** `extractArchive()` returns all contents at once (at most
 *   `maxTotalUncompressedBytes`); `createArchive()` holds the whole archive. Keep the limits in
 *   line with the memory of the process that runs it.
 * - **Paths are compared case-insensitively.** `Readme.md` beside `README.md`, or a file `a`
 *   beside `a/b`, is a `duplicate-path` on create and on extract, because extracting it to macOS
 *   or Windows would overwrite one with the other.
 * - **Directories:** on create, end a path with `/` (and pass empty `data`) for an empty
 *   directory; directories that hold files need no entry. On extract, `allowDirectories: false`
 *   accepts only flat archives.
 * - The convenience functions re-check the provider's output (paths and limits), so even a
 *   faulty bond cannot return an unsafe path; call them rather than the provider's methods.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './limits.js'
export * from './paths.js'
export * from './provider.js'
export * from './types.js'
