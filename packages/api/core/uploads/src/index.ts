/**
 * Uploads core interface for molecule.dev.
 *
 * Defines the standard interface for upload providers, {@link receiveUploads}: the route
 * middleware that receives a request's files into the bonded provider, and {@link sendUpload}, which
 * serves a stored file back as a download the browser does not open (never `stream.pipe(res)`).
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Streamed uploads vs bounded memory uploads:** `receiveUploads()` defaults to
 *   `storage: 'provider'` (streams directly to storage). For transient parsing (PDF/CSV)
 *   or signed webhooks, pass `storage: 'memory'` with tight `maxFileBytes`, read
 *   `getUploads(req, field)[0].buffer`, and verify magic bytes.
 * - **Auth first, ownership, & blob cleanup:** mount auth/rate-limit before
 *   `receiveUploads()`; persist `file.id` (never `file.location`) with `user_id`,
 *   enforce ownership (`404` on mismatch), and call `deleteFile(id)` on delete/replace.
 * - **Safe serving, refusal cleanup, & aborts:** serve via `sendUpload()` (never
 *   `stream.pipe(res)`). `receiveUploads()` rejects `415`/`413`/`400` and cleans up on
 *   throw or `>= 400`; `abortUpload()` rejects `uploadPromise` with `UploadAbortedError`.
 *
 * ### Notes
 *
 * A weak upload integration leaks files or trusts the client. {@link receiveUploads} does the
 * request side: it refuses wrong types, oversized files, extra files and non-multipart bodies
 * before the handler runs, removes partial files when a request fails or the client disconnects,
 * and removes the stored files when the route then fails. The handler still owns the rest:
 *
 * - **Own every file.** Persist the returned {@link UploadedFile} id with the uploader's
 *   `user_id`, and on read/delete load the row and 404 if it isn't the caller's: an
 *   unscoped `getFile(id)` is an IDOR (anyone enumerates everyone's files).
 * - **Put the auth check before `receiveUploads`**, so an anonymous request is refused before
 *   anything is stored.
 * - **Serve a stored file with {@link sendUpload}**, not `stream.pipe(res)`, which sends no type
 *   and lets the browser guess one: a file whose declared type lied would run on the app's
 *   origin. `sendUpload` sends `application/octet-stream` as an attachment with `nosniff`;
 *   `{ inline: true, type: file.mimetype }` shows an image, audio, video or plain text file.
 * - **The declared type is the client's claim.** `types` refuses what the client declares, and
 *   every provider refuses the types a browser runs (HTML, SVG, JavaScript, every XML type) with
 *   415. A route that stores any file, served back only through `sendUpload`, passes
 *   `allowActiveTypes: true`; a route that shows its files to users (an avatar) never does. When
 *   the content matters (an image you render or a PDF you parse), check the bytes too.
 * - **A failed route keeps nothing.** When the handler throws, or answers with a status of 400 or
 *   more, `receiveUploads` removes the files it stored. A client that goes away before the answer
 *   removes nothing: the handler may already have saved what points at the file. Call
 *   `discardUploads(req)` only when the handler fails yet answers 2xx (the failure in the body), so
 *   the stored files do not stay with nothing pointing at them.
 * - **Use `receiveUploads` rather than a multipart parser of your own.** The bundled provider
 *   bonds cap a file's size only through the parser's `'limit'` event on the stream
 *   (`'Stream limit reached.'` on `onError`); a plain stream is never size-limited.
 * - **Private by default.** Do NOT put user uploads on a public, guessable path; serve them
 *   through an authenticated route (or a short-lived signed URL). Public buckets leak files.
 * - **Persist the id, never the provider URL.** Store `file.id` (or a serve URL you build from
 *   it, e.g. `/api/files/<id>`), NEVER the raw `file.location`. A bucket URL 403s the moment
 *   storage is private (the default here), so a rendered `location` works only on the local
 *   filesystem bond and breaks on S3; and only the id lets a later route serve, delete, or
 *   REPLACE the object. Persisting `location` strands the file and makes it uncleanable.
 * - **Free the blob on delete AND replace.** Deleting the owning row must also call
 *   `deleteFile(id)`: a row-only delete orphans the object in storage forever. On REPLACE (a
 *   new upload overwriting a stored id) `deleteFile` the OLD id too, or every change leaks the
 *   previous blob. Both are best-effort (log, don't fail the request) and run AFTER the row
 *   write so a storage hiccup never leaves a row pointing at a gone object.
 * - **Never build a storage key from the raw client filename:** sanitize/generate the key
 *   server-side (path traversal / overwrite).
 * - **Stream to storage by default; use `storage: 'memory'` only for bounded transient reads.**
 *   Stored files stream directly via `NodeJS.ReadableStream` (`storage: 'provider'`, the default).
 *   When a route parses an uploaded file transiently without persisting the raw blob (e.g. PDF
 *   text extraction) or verifies a multipart webhook signature first, pass
 *   `receiveUploads({ field, storage: 'memory', maxFileBytes, types })` and read the bytes from
 *   `getUploads(req, field)[0].buffer` (copy into `new Uint8Array(file.buffer)` if a downstream
 *   parser transfers buffer ownership). Always keep `maxFileBytes`, `maxFiles`, `maxFields`, and
 *   `maxFieldBytes` tightly bounded in memory mode.
 * - **Aborting an upload is neither a success nor a failure.** `abortUpload()` rejects the
 *   file's `uploadPromise` with {@link UploadAbortedError} (it never resolves `uploadPromise`
 *   and never invokes the `upload()` call's `onError` for the abort itself), and what was written
 *   of the file is removed. This holds across every bundled provider, so swapping providers never
 *   changes what a consumer observes on abort. See {@link UploadAbortedError} for the full
 *   contract.
 *
 * @example
 * ```ts
 * import { Router } from 'express'
 * import { getProvider, getUploads, receiveUploads, sendUpload } from '@molecule/api-uploads'
 *
 * export function filesRouter(owner: (res: unknown) => string) {
 *   const r = Router()
 *   const owners = new Map<string, string>()
 *   r.post('/files', receiveUploads({ field: 'file', types: ['text/plain'] }), (req, res) => {
 *     const [f] = getUploads(req, 'file')
 *     owners.set(f.id, owner(res))
 *     res.status(201).json({ id: f.id })
 *   })
 *   r.get('/files/:id', async (req, res) => {
 *     const s = owners.get(req.params.id) === owner(res) ? await getProvider().getFile?.(req.params.id) : null
 *     if (!s) return res.status(404).end()
 *     await sendUpload(res, s)
 *   })
 *   return r
 * }
 * // id=$(curl -fsS -F file=@/tmp/a.txt localhost:$PORT/files | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).id")
 * // curl -fsS localhost:$PORT/files/$id
 * ```
 *
 * @example
 * ```ts
 * // Detailed upload lifecycle notes, error codes (400/413/415), and curl check:
 * import { getProvider, getUploads, receiveUploads, sendUpload } from '@molecule/api-uploads'
 * // a bond called setProvider() at startup; the default, `@molecule/api-uploads-filesystem`, stores
 * // files under FILE_UPLOAD_PATH (./uploads), a folder that ignores itself in git: no .gitignore entry
 *
 * router.post(
 *   '/files',
 *   requireAuth, // refuse anonymous requests before anything is stored
 *   receiveUploads({
 *     field: 'file',
 *     maxFileBytes: 5 * 1024 * 1024, // optional; 10 MiB when left out
 *     types: ['image/png', 'image/jpeg', 'application/pdf', 'text/plain'],
 *   }), // refuses: 415 not multipart or another type, 413 too large or too many, 400 no file or another field
 *   async (req, res) => {
 *     const [file] = getUploads(req, 'file') // fully stored; refusals never reach here
 *     await saveFileRow({ id: file.id, userId: getUserId(res), name: file.filename }) // own it
 *     res.status(201).json({ id: file.id }) // a throw or a 4xx/5xx answer removes the stored file
 *   },
 * )
 *
 * router.get('/files/:id', async (req, res) => {
 *   const row = await getFileRow(req.params.id)
 *   if (!row || row.userId !== getUserId(res)) return res.status(404).end() // ownership -> no IDOR
 *   const stream = await getProvider().getFile?.(row.id) // null for any id no stored file has, `../x` too
 *   if (!stream) return res.status(404).end()
 *   await sendUpload(res, stream, { filename: row.name }) // a download; { inline: true, type } shows an image
 * })
 *
 * // Try it with the server running (curl builds the multipart body; add your auth header). A .txt
 * // file goes up as text/plain, which `types` allows:
 * //   echo hi > /tmp/a.txt
 * //   id=$(curl -fsS -F file=@/tmp/a.txt localhost:$PORT/files | node -pe 'JSON.parse(fs.readFileSync(0)).id')
 * //   curl -fsS localhost:$PORT/files/$id   -> hi
 * ```
 *
 * @e2e
 * Integration checklist: drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix, not a skip:
 * - [ ] Uploading a valid file through the UI shows progress/confirmation and the
 *   file appears in the user's file list.
 * - [ ] The uploaded content is retrievable: opening/downloading it returns the
 *   same content (an uploaded image actually renders).
 * - [ ] A disallowed file type is rejected with a visible error and does NOT
 *   appear in the list.
 * - [ ] An over-the-cap file is rejected cleanly (visible error, no partial
 *   phantom entry).
 * - [ ] Ownership is enforced: a second signed-in user cannot retrieve the first
 *   user's file by its id/URL (404, not the file).
 * - [ ] Deleting a file removes it from the list, and it stays gone (and
 *   unretrievable) after a full reload.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './receive.js'
export * from './send.js'
export * from './types.js'
