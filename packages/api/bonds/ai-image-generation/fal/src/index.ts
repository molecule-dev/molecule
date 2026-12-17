/**
 * fal.ai image generation provider for `@molecule/api-ai-image-generation`.
 *
 * Runs fal-hosted image models over fal's REST API with global `fetch` (no
 * SDK): text-to-image on `fal-ai/flux/schnell` by default (`FAL_IMAGE_MODEL`
 * overrides it), image-to-image, instruction editing (FLUX Kontext),
 * masked inpainting (FLUX Fill) and upscaling, each on its own endpoint. All
 * five core operations are implemented. Wire it with
 * `setProvider(provider)` (or `setProvider(createProvider({ … }))`) from the
 * core; `FAL_KEY` is read on every call (server-side only). Results are
 * TEMPORARY public fal CDN URLs — download and store any image the app keeps.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai-image-generation'
 * import { createProvider } from '@molecule/api-ai-image-generation-fal'
 *
 * // Reads FAL_KEY (and FAL_IMAGE_MODEL / FAL_BASE_URL) on each call, never at import.
 * // 'queue' polls fal's queue (recommended for slow models); the default is 'sync'.
 * setProvider(createProvider({ mode: 'queue' }))
 *
 * const fal = requireProvider()
 * const { images } = await fal.generate({
 *   prompt: 'A watercolor fox reading a book, warm afternoon light',
 *   size: '1024x768', // WIDTHxHEIGHT, 'auto', or a fal preset such as 'landscape_16_9'
 * })
 * // images[0].url is a temporary fal CDN URL: download it and store it (e.g. via the uploads bond).
 *
 * // Instruction edit (FLUX Kontext). An image may be a URL, a data: URI, base64, or a Buffer.
 * if (fal.edit && images[0]?.url) {
 *   const edited = await fal.edit({ prompt: 'Make it a snowy night', image: images[0].url })
 *   console.log(edited.model, edited.images.length)
 * }
 * ```
 *
 * @remarks
 * - **Each operation has its own endpoint.** `generate`/`generateImage` use
 *   `defaultModel` → `FAL_IMAGE_MODEL` → `fal-ai/flux/schnell`;
 *   `imageToImage` uses `fal-ai/flux/dev/image-to-image`; `edit` uses
 *   `fal-ai/flux-pro/kontext` without a mask and `fal-ai/flux-pro/v1/fill`
 *   with one (`mask_url`, white = repaint); `upscale` uses
 *   `fal-ai/clarity-upscaler`. Override per call with `params.model` (except
 *   `upscale`) or per provider with `imageToImageModel` / `editModel` /
 *   `inpaintModel` / `upscaleModel`. Setting `FAL_IMAGE_MODEL` to an edit or
 *   upscale endpoint is a mistake: it only drives text-to-image.
 * - **Inputs follow the FLUX-family schema.** `size: '1024x768'` (or
 *   `width`/`height`) is sent as `image_size: { width, height }`; fal preset
 *   names pass through; `aspectRatio: '16:9'` becomes a 1024-px-long-side
 *   size (1024x576). `n`/`count` → `num_images` (FLUX allows 1–4), `steps` →
 *   `num_inference_steps`, `guidanceScale` → `guidance_scale`. `quality`,
 *   `style` and `stylePreset` are not forwarded. A model with another schema
 *   (e.g. one that takes `aspect_ratio`) ignores inputs it does not know: put
 *   its fields in `defaultInput`, which is merged under the mapped fields on
 *   every request.
 * - **`responseFormat: 'base64'` sets fal's `sync_mode`.** Images then come
 *   back inline as `base64` + `mimeType` (and are not kept in fal's request
 *   history); otherwise each image is a `url` on fal's CDN (`*.fal.media`),
 *   public and subject to the account's media expiration — never hotlink it.
 *   FLUX returns JPEG unless `outputFormat: 'png'` is passed to
 *   `generateImage`. Images also carry the `seed` fal used, and
 *   `revisedPrompt` when the endpoint rewrote the prompt.
 * - **Sync vs queue.** `'sync'` (default) holds one HTTP request to
 *   `fal.run` until the image is ready. `'queue'` submits to
 *   `queue.fal.run`, polls every `pollIntervalMs` (1000), then fetches the
 *   result; when `timeoutMs` (300000, the whole call) runs out it asks fal to
 *   cancel the request, and the error says whether that landed. A 429 is
 *   retried (`maxRetries`, 2; `Retry-After` honoured); a sync run or queue
 *   submit is NEVER retried after a 5xx or network failure, since it may
 *   already have run and been billed. Only idempotent queue GETs retry those.
 * - **Safety checker.** fal blacks out images it flags as NSFW. This bond
 *   drops flagged images (logged as a warning) and throws `FalImageError`
 *   with `code: 'content_policy_violation'` (status 422) when every image was
 *   flagged — show the user a "try another prompt" message, not a black
 *   image. Turning the checker off needs fal account approval.
 * - **Errors are `FalImageError`** with `status` (fal's HTTP status: 401/403/404
 *   key, permission or endpoint-lookup problems, 422 invalid input —
 *   `body.detail` lists each field and reason — 429 rate or concurrency
 *   limit; 0 = unreachable or
 *   timed out; 502 = unusable 2xx answer), `code` (fal's `error_type`, e.g.
 *   `request_timeout`, or `network_error` / `timeout` / `empty_output`),
 *   `body` and, in queue mode, `requestId`. They are NOT tagged with
 *   `statusCode`, so the API answers a generic 500 unless the route catches
 *   them. A missing `FAL_KEY` throws the tagged `config.notConfigured` error
 *   (503) before any request; malformed params (`size: 'big'`, one of
 *   `width`/`height`, `upscale({ width })`, a bad endpoint id) throw a
 *   `TypeError`/`RangeError` before any request.
 * - **Images in.** `image`, `mask` and `images` accept an http(s) URL or
 *   `data:` URI (sent as-is), or a Buffer / base64 string (sent as a `data:`
 *   URI, MIME type sniffed). Inline images inflate the request — prefer a URL
 *   for large files. `edit({ images })` sends `image_urls` (with `image`
 *   first) for multi-reference endpoints such as
 *   `fal-ai/flux-pro/kontext/max/multi`; single-image endpoints use `image`.
 * - **Hosts.** `FAL_BASE_URL` replaces BOTH `https://fal.run` and
 *   `https://queue.fal.run` (set `queueBaseUrl` to split them). The bond
 *   dials `fal.run` and `queue.fal.run`; the app's own download of result
 *   images dials `*.fal.media`. Queue status/result URLs from fal are
 *   followed only when they sit under the configured queue base URL, so the
 *   key is never sent elsewhere.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './defaults.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
