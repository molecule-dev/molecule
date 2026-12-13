/**
 * File upload core interface for molecule.dev.
 *
 * Provides a framework-agnostic contract for file uploads with progress
 * tracking, validation, drag-and-drop support, and multi-file queues.
 * Bond a provider (e.g. `@molecule/app-file-upload-filepond`) at startup,
 * then use {@link createUploader} anywhere.
 *
 * @example
 * ```typescript
 * import { createUploader } from '@molecule/app-file-upload'
 *
 * const uploader = createUploader({
 *   destination: { url: '/api/upload' },
 *   validation: { maxSize: 10 * 1024 * 1024, acceptedTypes: ['image/*'] },
 *   multiple: true,
 *   autoUpload: true,
 *   events: {
 *     onComplete: (file) => console.log(`Uploaded: ${file.name}`),
 *   },
 * })
 * ```
 *
 * @remarks
 * - **Client-side `validation` is UX, NOT a security boundary.** It gives instant
 *   feedback, but a request can skip the uploader entirely — the SERVER must
 *   re-validate size, type, and content of every upload, and enforce authorization.
 * - **Transport selection.** When no custom `destination.transport` is provided
 *   and an HTTP client is bonded (`@molecule/app-http`), uploads route through
 *   the bonded client by default (`destination.useBondedHttp !== false`), inheriting
 *   its `baseURL`, auth headers, and interceptors. When no HTTP client is bonded
 *   — or when `destination.useBondedHttp` is set to `false` (e.g. to get native
 *   XHR upload progress events) — the provider sends directly to `destination.url`
 *   via XHR/fetch (give a relative path like `'/api/upload'`, never a hardcoded
 *   `http://localhost…`, and pass auth via `destination.headers` or `withCredentials`).
 *   Supply `destination.transport` to fully control how `FormData` is transmitted.
 * - **Structured HTTP errors & typed results.** Non-2xx responses parse JSON
 *   `{ error, errorKey, message }` bodies into an {@link UploadHttpError} passed
 *   as the 3rd argument to `events.onError`. Pass `destination.parseResponse` to
 *   store a typed non-string object on `UploadFile<TResult>.result`. Wire
 *   `events.onDiscard` and `events.onLateSuccess` to clean up server orphans when
 *   an upload completes after cancellation or removal.
 * - `autoUpload` defaults to `false` — without it, call `upload()` on the instance
 *   or files sit queued forever.
 * - Wire the bond once at startup (`setProvider(provider)` from e.g.
 *   `@molecule/app-file-upload-filepond`); `createUploader` throws with the fix
 *   named if nothing is bonded. Any upload UI you render (drop zone, progress,
 *   errors) styles via `getClassMap()`/`cm.*` with text through
 *   `t('key', values, { defaultValue })`.
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
 * - [ ] Picking a valid file via the picker starts the upload and shows
 *   per-file progress through to a completed state.
 * - [ ] Dragging and dropping a file onto the drop zone uploads it the same
 *   way.
 * - [ ] The completed upload appears wherever this app uses it (file list,
 *   avatar, attachment) — completion is not just a toast.
 * - [ ] A file that fails validation (too large, wrong type) is rejected with
 *   a visible message and is never sent to the server.
 * - [ ] With multiple files (if enabled), each file's progress and completion
 *   track independently and all complete.
 * - [ ] Canceling/removing a queued or in-flight file stops it and clears it
 *   from the queue.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
