/**
 * Replicate image-generation provider for `@molecule/api-ai-image-generation`
 * (FLUX.1 [schnell] by default; any Replicate text-to-image model).
 *
 * Exports a ready `provider` (env read on every call) and `createProvider()`
 * for overrides. Implements `generate()` and `generateImage()` only — there is
 * NO `edit`, `imageToImage` or `upscale`, so feature-detect before calling
 * them. Output URLs point at Replicate's delivery host and EXPIRE after about
 * an hour: download and store every image the app keeps (or pass
 * `responseFormat: 'base64'` to `generate()` and the bond downloads it).
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai-image-generation'
 * import { createProvider, provider } from '@molecule/api-ai-image-generation-replicate'
 *
 * // Reads REPLICATE_API_TOKEN (plus optional REPLICATE_IMAGE_MODEL / REPLICATE_BASE_URL) on each call.
 * setProvider(provider)
 *
 * const { images } = await requireProvider().generate({
 *   prompt: 'A watercolor fox reading a book',
 *   size: '1792x1024', // sent as the closest FLUX aspect_ratio: '16:9'
 *   n: 2, // num_outputs — flux-schnell accepts 1 to 4
 *   responseFormat: 'base64', // download the files now; the URLs expire after about an hour
 * })
 * // images[i].base64 + images[i].mimeType ('image/webp' — flux-schnell's default format)
 *
 * // Model-specific inputs ride on defaultInput; generateImage takes the Stability-style params.
 * const fast = createProvider({ defaultInput: { go_fast: true, megapixels: '1' } })
 * const { images: posters } = await fast.generateImage({
 *   prompt: 'A retro travel poster of Lisbon',
 *   aspectRatio: '2:3',
 *   seed: 42,
 *   outputFormat: 'png',
 * })
 * // posters[0].url — a short-lived replicate.delivery URL; posters[0].seed === 42
 * ```
 *
 * @remarks
 * - **Wiring:** `setProvider(provider)` (or the equivalent
 *   `bond('ai-image-generation', provider)`) once at startup. `REPLICATE_API_TOKEN`
 *   is SERVER-side only; when it is missing every call throws the tagged
 *   `config.notConfigured` error (a clean 503) before any request is sent.
 * - **Model ids:** an official model such as `black-forest-labs/flux-schnell`
 *   runs as `owner/name` (its latest version, via
 *   `POST /models/{owner}/{name}/predictions`). A community model needs an exact
 *   version — `owner/name:version` or the bare 64-character version id, copied
 *   from the model's API page (sent as `POST /predictions` with `version`). Set
 *   it per call with `model`, per provider with `defaultModel`, or app-wide with
 *   `REPLICATE_IMAGE_MODEL`.
 * - **Every model has its own inputs.** The core params are mapped by
 *   `inputDialect`: `'flux'` (default — `aspect_ratio`, `num_outputs`,
 *   `num_inference_steps`, `guidance`, `seed`, `output_format` with `jpeg` sent
 *   as `jpg`) or `'sdxl'` (`width`, `height`, `num_outputs`,
 *   `num_inference_steps`, `guidance_scale`, `negative_prompt`, `seed`). In the
 *   flux dialect `size` / `width`+`height` become the closest of
 *   `REPLICATE_FLUX_ASPECT_RATIOS`. Never forwarded: `quality`, `style`,
 *   `stylePreset`; `negativePrompt` only in sdxl; `outputFormat` and
 *   `aspectRatio` only in flux. Anything else the model takes goes in
 *   `defaultInput`. Replicate validates inputs against the model's schema and
 *   answers an out-of-range value (flux-schnell: `num_outputs` and
 *   `num_inference_steps` 1 to 4) with HTTP 422.
 * - **Waiting:** the create request sends `Prefer: wait` (Replicate holds it up
 *   to 60 s); a prediction still running after that is polled with
 *   `GET /predictions/{id}` every `pollIntervalMs` (default 1000) until
 *   `succeeded`, `failed` or `canceled`. `timeoutMs` (default 300000) bounds the
 *   whole call; a prediction still running at the deadline is canceled (best
 *   effort) and the call throws a `timeout` error.
 * - **Retries:** only a 429 on create is retried (twice, honoring
 *   `Retry-After`) — any other create failure is thrown, because a retried
 *   create could run and bill the model twice. Rate-limit, 5xx and connection
 *   errors while polling are polled through until the deadline.
 * - **Results:** each output becomes one image with `url` (or `base64` for a
 *   `data:` output or `responseFormat: 'base64'`) and `mimeType` when it is
 *   known. `revisedPrompt` is never set, and `seed` only when the call passed a
 *   seed and got exactly one image.
 * - **Errors are `ReplicateImageError`** with `status` (the HTTP status; 0 =
 *   unreachable or timed out; 502 = the prediction failed, was canceled or
 *   produced no image), `code` (Replicate's error title, or `download_failed`),
 *   `body`, `reason` (`http` | `network` | `timeout` | `prediction_failed` |
 *   `prediction_canceled` | `invalid_output`) and `predictionId`. Invalid params
 *   (empty prompt, non-integer `n`, malformed `size`, bad model id) throw a
 *   `TypeError` before any request.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
