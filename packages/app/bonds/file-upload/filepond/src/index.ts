/**
 * FilePond file upload provider for the molecule file upload interface.
 *
 * Implements `FileUploadProvider` from `@molecule/app-file-upload` using a
 * headless upload engine with validation, progress tracking, concurrency
 * control, and image preview generation following FilePond's patterns.
 *
 * @example
 * ```typescript
 * import { provider } from '@molecule/app-file-upload-filepond'
 * import { setProvider } from '@molecule/app-file-upload'
 *
 * setProvider(provider)
 * ```
 *
 * @remarks
 * Transport is ONE multipart/form-data request per file to
 * `destination.url` (default method POST, default field name `'file'`,
 * `additionalData` appended as extra fields). When `destination.transport` is
 * supplied it runs directly; otherwise if a bonded HTTP client (`@molecule/app-http`)
 * is registered and `destination.useBondedHttp !== false`, uploads route through
 * it; otherwise XMLHttpRequest (browser, with progress events) or `fetch` is used.
 * Non-2xx responses parse JSON `{ error, errorKey, message }` bodies into an
 * `UploadHttpError` passed as the 3rd argument to `events.onError`. Successful
 * responses are parsed as JSON when possible (else raw text) and can be reshaped
 * into any typed result via `destination.parseResponse` without stringifying
 * non-string values. Cancelling or removing an in-flight file triggers
 * `events.onDiscard`, and if its underlying transport still resolves afterward,
 * `events.onLateSuccess` fires so the caller can clean up the server artifact.
 * This is NOT FilePond's process/revert server protocol — any endpoint accepting
 * a multipart POST works. Files that fail validation are reported via
 * `events.onValidationError` and NEVER enter the queue (they won't appear in
 * `getFiles()`). `timeout` defaults to 0 (no timeout). Every error/validation
 * message routes through `t()` under the `fileUpload.error.*` namespace with an
 * English `defaultValue`, so English works out of the box; the
 * `@molecule/app-locales-file-upload` companion bond translates them.
 * Interpolated messages expose `{{maxSize}}`, `{{minSize}}`, `{{type}}`,
 * `{{extension}}`, `{{maxFiles}}`, and `{{status}}`.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
export { UploadHttpError } from '@molecule/app-file-upload'
