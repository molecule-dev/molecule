/**
 * Native SDK-free HTTP + NDJSON + WebSocket client for Fly Sprites 2 (`2026-12-01`).
 *
 * Speaks `https://api.sprites.dev/v1/*` directly with the `Sprites-Api-Version`
 * header so the bond has zero third-party SDK dependencies and full access to
 * Sprites 2 features: explicit start/stop/suspend, checkpointing and forking,
 * custom OCI images, per-service URLs, keep-awake leases, org capacity counts,
 * binary-safe base64 exec, and interactive WebSocket PTY spawn.
 *
 * @module
 */

import type { SpawnHandle, SpawnOptions } from '@molecule/api-code-sandbox'

import type { PolicyRule, SpritesAutoIdle, SpritesInitMode, SpritesWebSocketCtor } from './types.js'
import { SPRITES_API_VERSION } from './types.js'

/** Maximum single-request payload accepted by `PUT /v1/sprites/{name}/fs/write` (16 MiB). */
export const SPRITES_FS_WRITE_MAX_BYTES = 16 * 1024 * 1024

/** Maximum `timeout_ms` accepted by `POST /v1/sprites/{name}/exec` (10 minutes). */
export const SPRITES_EXEC_MAX_TIMEOUT_MS = 600_000

/** Maximum `max_output_bytes` accepted by `POST /v1/sprites/{name}/exec` (10 MiB). */
export const SPRITES_EXEC_MAX_OUTPUT_BYTES = 10 * 1024 * 1024

/** Default Sprites API base URL. */
export const DEFAULT_SPRITES_BASE_URL = 'https://api.sprites.dev'

/**
 * Structured error surfaced by the Sprites 2 API (both HTTP status failures and
 * in-stream NDJSON `type: "error"` events).
 */
export class SpritesApiError extends Error {
  readonly statusCode: number
  readonly code?: string
  readonly requestId?: string
  readonly retryAfterSeconds?: number

  constructor(
    message: string,
    opts: {
      statusCode: number
      code?: string
      requestId?: string
      retryAfterSeconds?: number
    },
  ) {
    super(message)
    this.name = 'SpritesApiError'
    this.statusCode = opts.statusCode
    this.code = opts.code
    this.requestId = opts.requestId
    this.retryAfterSeconds = opts.retryAfterSeconds
  }
}

/** Sprites 2 resource, image, and idle configuration block. */
export interface SpriteV2Config {
  image_url?: string
  image_auth?: string
  image_visibility?: string
  init?: SpritesInitMode
  ephemeral_disk?: boolean
  auto_idle?: SpritesAutoIdle
  idle_timeout_ms?: number | null
  max_cpus?: number
  max_ram_gb?: number
  max_disk_gb?: number
  platform?: string
}

/** Sprites 2 URL access configuration. */
export interface SpriteV2UrlSettings {
  auth?: 'public' | 'sprite'
  private_access?: string
  services?: Record<string, { auth: 'public' | 'sprite' }>
}

/** Sprites 2 named service endpoint definition. */
export interface SpriteV2ServiceEndpoint {
  port: number
  protocol?: 'http' | 'tcp'
}

/** Sprites 2 named service process definition. */
export interface SpriteV2ServiceProcess {
  argv?: string[] | null
  shell?: string | null
  cwd?: string | null
  env?: Record<string, string> | null
}

/** Sprites 2 named service definition (`PUT /v1/sprites/{name}/services/{service}`). */
export interface SpriteV2ServiceDefinition {
  description?: string | null
  desired_state?: 'running' | 'stopped'
  endpoint?: SpriteV2ServiceEndpoint | null
  needs?: string[] | null
  process?: SpriteV2ServiceProcess | null
  restart?: 'always' | 'on-failure' | 'never'
  stop_grace_ms?: number | null
  stop_signal?: string | null
}

/** Sprites 2 named service record returned by GET/list endpoints. */
export interface SpriteV2ServiceRecord extends SpriteV2ServiceDefinition {
  exposure?: 'public' | 'authenticated' | 'internal'
  internal_url?: string
  public_url?: string
  runtime?: {
    running?: boolean
    ready?: boolean
    status?: string
    error?: string | null
    last_exit_status?: number | null
  }
}

/** Last start metadata reported on a Sprite record. */
export interface SpriteV2LastStart {
  at_ms?: number
  from?: string
  reason?: string | null
  resumed?: boolean
}

/** Fork provenance reported on a forked Sprite record. */
export interface SpriteV2ForkOrigin {
  checkpoint_id?: string
  source_compute_ref?: string
}

/** Full Sprite record returned by Sprites 2 API endpoints. */
export interface SpriteV2Record {
  id?: string
  name: string
  ref?: string
  organization?: string
  status?: string
  backend?: string | null
  url?: string
  url_settings?: SpriteV2UrlSettings
  labels?: string[]
  config?: SpriteV2Config
  services?: Record<string, SpriteV2ServiceRecord>
  created_at?: string | null
  created_at_ms?: number
  updated_at?: string | null
  updated_at_ms?: number
  last_start?: SpriteV2LastStart | null
  current_checkpoint_id?: string
  fork_origin?: SpriteV2ForkOrigin | null
  fork_depth?: number
  last_error?: string
  last_error_message?: string
}

/** Paginated response from `GET /v1/sprites`. */
export interface SpriteV2ListResponse {
  name?: string | null
  sprites: SpriteV2Record[]
  has_more?: boolean
  next_continuation_token?: string | null
  running?: number
  warm?: number
  suspended?: number
  cold?: number
  running_limit?: number
  warm_limit?: number
  org?: {
    name?: string
    running?: number
    warm?: number
    cold?: number
    running_limit?: number
    warm_limit?: number
  }
}

/** Request body for `POST /v1/sprites`. */
export interface CreateSpriteV2Request {
  name: string
  labels?: string[]
  config?: SpriteV2Config
  url_settings?: SpriteV2UrlSettings
  services?: Record<string, SpriteV2ServiceDefinition>
  start?: boolean
  external_group_id?: string
}

/** Request body for `PUT /v1/sprites/{name}`. */
export interface UpdateSpriteV2Request {
  config?: SpriteV2Config
  labels?: string[]
  add_labels?: string[]
  remove_labels?: string[]
  url_settings?: SpriteV2UrlSettings
  services?: Record<string, SpriteV2ServiceDefinition>
}

/** Request body for `POST /v1/sprites/{name}/exec`. */
export interface ExecV2Request {
  argv?: string[]
  command?: string
  dir?: string
  env?: Record<string, string>
  user?: string
  timeout_ms?: number
  max_output_bytes?: number
  output_encoding?: 'text' | 'base64'
  stream?: boolean
  tty?: boolean
}

/** Collected result of a Sprites 2 `POST /exec` call. */
export interface ExecV2Result {
  stdout: string
  stderr: string
  exitCode: number
  truncated?: boolean
}

/** Collected binary result of a Sprites 2 base64 `POST /exec` call. */
export interface ExecV2BytesResult {
  stdout: Uint8Array
  stderr: string
  exitCode: number
}

/** Result of `POST /start`. */
export interface StartSpriteV2Result {
  status: string
  from?: string
  resumed: boolean
}

/** Result of `POST /stop` or `POST /suspend`. */
export interface StopSpriteV2Result {
  status: string
  mode?: string
  reason?: string
}

/** Checkpoint record returned by `GET /v1/sprites/{name}/checkpoints`. */
export interface SpriteV2Checkpoint {
  id: string
  create_time?: string
  comment?: string
  is_auto?: boolean
}

/** Request body for `POST /v1/sprites/{name}/fork`. */
export interface ForkSpriteV2Request {
  id: string
  new_sprite_name?: string
  ephemeral_disk?: boolean
  labels?: string[]
  url_settings?: SpriteV2UrlSettings
}

/** Keep-awake lease record. */
export interface KeepAwakeV2Response {
  auto_idle?: boolean
  idle_timeout_ms?: number
  keep_awake_until_ms?: number | null
  max_keep_awake_ms?: number
}

/** Options for constructing {@link SpritesV2Client}. */
export interface SpritesV2ClientOptions {
  token: string
  baseUrl?: string
  apiVersion?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  WebSocket?: typeof globalThis.WebSocket | SpritesWebSocketCtor
}

/**
 * Extracts a structured {@link SpritesApiError} from an error JSON line or HTTP error body.
 *
 * @param body - Parsed JSON body (or raw text).
 * @param statusCode - HTTP status code (200 for in-stream NDJSON errors).
 * @param retryAfterHeader - Optional `Retry-After` HTTP header value.
 * @returns The structured API error.
 */
function toApiError(
  body: unknown,
  statusCode: number,
  retryAfterHeader?: string | null,
): SpritesApiError {
  const retryParsed = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN
  const retryAfterSeconds = Number.isFinite(retryParsed) ? retryParsed : undefined

  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>
    const nested =
      rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : null
    if (nested) {
      const code = typeof nested.code === 'string' ? nested.code : undefined
      const requestId = typeof nested.request_id === 'string' ? nested.request_id : undefined
      const msg =
        typeof nested.message === 'string'
          ? nested.message
          : code
            ? `Sprites API error (${code})`
            : `Sprites API error (HTTP ${statusCode})`
      return new SpritesApiError(msg, { statusCode, code, requestId, retryAfterSeconds })
    }
    const code = typeof rec.code === 'string' ? rec.code : undefined
    const requestId = typeof rec.request_id === 'string' ? rec.request_id : undefined
    const msg =
      typeof rec.error === 'string'
        ? rec.error
        : typeof rec.message === 'string'
          ? rec.message
          : code
            ? `Sprites API error (${code})`
            : `Sprites API error (HTTP ${statusCode})`
    return new SpritesApiError(msg, { statusCode, code, requestId, retryAfterSeconds })
  }

  const text =
    typeof body === 'string' && body.trim() ? body.trim() : `Sprites API error (HTTP ${statusCode})`
  return new SpritesApiError(text, { statusCode, retryAfterSeconds })
}

/**
 * Checks if a parsed NDJSON event represents an in-stream failure and throws {@link SpritesApiError}.
 *
 * @param event - Parsed JSON line from an NDJSON stream.
 */
function assertNotErrorEvent(event: Record<string, unknown>): void {
  if (event.type === 'error') {
    throw toApiError(event, 200)
  }
  if (typeof event.error === 'string' && event.error && typeof event.type !== 'string') {
    throw toApiError(event, 200)
  }
}

/**
 * Parses a response body that may be either a single JSON object or newline-delimited JSON.
 *
 * @param response - The HTTP response.
 * @returns Every parsed JSON object in stream order.
 */
async function readEvents(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text()
  const trimmed = text.trim()
  if (!trimmed) return []

  // Fast path for single JSON payloads (possibly pretty-printed across lines).
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('ndjson')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        assertNotErrorEvent(obj)
        return [obj]
      }
    } catch (error) {
      if (error instanceof SpritesApiError) throw error
      // Fall through to line-by-line NDJSON parsing.
    }
  }

  const events: Record<string, unknown>[] = []
  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_error) {
      // Skip non-JSON diagnostic lines in an NDJSON stream.
      continue
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      assertNotErrorEvent(obj)
      events.push(obj)
    }
  }
  return events
}

/**
 * Incrementally yields parsed JSON events from a streaming NDJSON HTTP response.
 *
 * @param response - The streaming HTTP response.
 * @yields {Record<string, unknown>} Parsed JSON event objects in stream order.
 */
async function* streamEvents(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) {
    for (const ev of await readEvents(response)) yield ev
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          assertNotErrorEvent(parsed)
          yield parsed
        }
        newlineIdx = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    const trailing = buffer.trim()
    if (trailing) {
      const parsed = JSON.parse(trailing) as Record<string, unknown>
      assertNotErrorEvent(parsed)
      yield parsed
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Sanitizes one label segment (key or value) into Sprites 2's accepted label alphabet
 * (`[a-z0-9._-]`). Sprites 2 rejects `=` and uppercase/whitespace inside label strings.
 *
 * @param value - Raw key or value string.
 * @returns Sanitized segment.
 */
function sanitizeLabelSegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Encodes a `Record<string, string>` label map into Sprites 2's `string[]` label list (`key:value`).
 *
 * @param labels - Caller label map.
 * @returns Deduplicated label strings (capped at Sprites 2's 64-label ceiling).
 */
export function encodeSpriteLabels(labels: Record<string, string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const [rawKey, rawVal] of Object.entries(labels)) {
    const key = sanitizeLabelSegment(rawKey)
    const val = sanitizeLabelSegment(rawVal)
    if (!key) continue
    const entry = val ? `${key}:${val}` : key
    if (seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
    if (out.length >= 64) break
  }
  return out
}

/**
 * Decodes Sprites 2's `string[]` labels back into a key-value map (splitting on the first `:`).
 *
 * @param labels - Sprite labels from the API.
 * @returns Key-value label map.
 */
export function decodeSpriteLabels(labels: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!labels) return out
  for (const raw of labels) {
    const idx = raw.indexOf(':')
    if (idx > 0) {
      out[raw.slice(0, idx)] = raw.slice(idx + 1)
    } else if (raw) {
      out[raw] = 'true'
    }
  }
  return out
}

/**
 * Unwraps a Sprite payload that may appear directly or under `.data` / `.sprite`.
 *
 * @param obj - Raw JSON event or response object.
 * @returns The Sprite record.
 */
function unwrapSprite(obj: Record<string, unknown>): SpriteV2Record {
  if (obj.sprite && typeof obj.sprite === 'object') {
    return obj.sprite as SpriteV2Record
  }
  if (obj.data && typeof obj.data === 'object' && 'name' in (obj.data as Record<string, unknown>)) {
    return obj.data as SpriteV2Record
  }
  return {
    ...(obj as Partial<SpriteV2Record>),
    name: typeof obj.name === 'string' ? obj.name : '',
  }
}

/**
 * Native HTTP + WebSocket client for Fly Sprites 2 (`Sprites-Api-Version: 2026-12-01`).
 */
export class SpritesV2Client {
  readonly baseUrl: string
  readonly apiVersion: string
  private readonly token: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly wsCtor?: typeof globalThis.WebSocket | SpritesWebSocketCtor

  constructor(options: SpritesV2ClientOptions) {
    this.token = options.token
    this.baseUrl = (options.baseUrl ?? DEFAULT_SPRITES_BASE_URL).replace(/\/+$/, '')
    this.apiVersion = options.apiVersion ?? SPRITES_API_VERSION
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.wsCtor = options.WebSocket ?? globalThis.WebSocket
  }

  /** Base headers attached to every Sprites 2 request. */
  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      'Sprites-Api-Version': this.apiVersion,
      ...extra,
    }
  }

  /** Performs a raw HTTP request, turning non-2xx responses into {@link SpritesApiError}. */
  private async request(
    method: string,
    path: string,
    opts?: {
      body?: string | Uint8Array
      headers?: Record<string, string>
      timeoutMs?: number
    },
  ): Promise<Response> {
    const timeout = opts?.timeoutMs ?? this.timeoutMs
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.authHeaders(opts?.headers),
      body: opts?.body as BodyInit | undefined,
      signal: timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
    })
    if (!response.ok) {
      const rawText = await response.text().catch((_error) => {
        // Error body may be unreadable if the stream closed early; status code still surfaces.
        return ''
      })
      let parsed: unknown = rawText
      try {
        parsed = rawText ? JSON.parse(rawText) : rawText
      } catch (_error) {
        // Non-JSON error body; pass raw plaintext to toApiError.
      }
      throw toApiError(parsed, response.status, response.headers.get('retry-after'))
    }
    return response
  }

  /** Sends a JSON request and parses a JSON response body. */
  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const response = await this.request(method, path, {
      body: body !== undefined ? JSON.stringify(body) : undefined,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      timeoutMs,
    })
    const text = await response.text()
    if (!text.trim()) return {} as T
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      assertNotErrorEvent(parsed as Record<string, unknown>)
    }
    return parsed as T
  }

  /** Sends a JSON request and reads all JSON / NDJSON stream events. */
  private async requestEvents(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>[]> {
    const response = await this.request(method, path, {
      body: body !== undefined ? JSON.stringify(body) : undefined,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      timeoutMs,
    })
    return readEvents(response)
  }

  /** Creates a new Sprite (`POST /v1/sprites`). */
  async createSprite(req: CreateSpriteV2Request, timeoutMs?: number): Promise<SpriteV2Record> {
    // Pulling a custom OCI image can take several minutes; allow generous create timeout.
    const events = await this.requestEvents(
      'POST',
      '/v1/sprites',
      req,
      timeoutMs ?? Math.max(this.timeoutMs, 180_000),
    )
    const last = events.at(-1)
    if (!last) {
      throw new SpritesApiError('Empty response creating sprite', { statusCode: 502 })
    }
    return unwrapSprite(last)
  }

  /** Reads one Sprite passively without waking it (`GET /v1/sprites/{name}`). */
  async getSprite(name: string): Promise<SpriteV2Record> {
    const raw = await this.requestJson<Record<string, unknown>>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}`,
    )
    return unwrapSprite(raw)
  }

  /** Updates Sprite config, labels, services, or URL settings (`PUT /v1/sprites/{name}`). */
  async updateSprite(name: string, req: UpdateSpriteV2Request): Promise<SpriteV2Record> {
    const events = await this.requestEvents('PUT', `/v1/sprites/${encodeURIComponent(name)}`, req)
    const last = events.at(-1)
    return last ? unwrapSprite(last) : this.getSprite(name)
  }

  /** Permanently deletes a Sprite (`DELETE /v1/sprites/{name}`). */
  async deleteSprite(name: string): Promise<void> {
    await this.request('DELETE', `/v1/sprites/${encodeURIComponent(name)}`)
  }

  /** Lists Sprites with pagination and org capacity counts (`GET /v1/sprites`). */
  async listSprites(opts?: {
    prefix?: string
    maxResults?: number
    continuationToken?: string
  }): Promise<SpriteV2ListResponse> {
    const params = new URLSearchParams()
    if (opts?.prefix) params.set('prefix', opts.prefix)
    if (opts?.maxResults !== undefined) params.set('max_results', String(opts.maxResults))
    if (opts?.continuationToken) params.set('continuation_token', opts.continuationToken)
    const qs = params.toString()
    return this.requestJson<SpriteV2ListResponse>('GET', `/v1/sprites${qs ? `?${qs}` : ''}`)
  }

  /** Starts or resumes a Sprite (`POST /v1/sprites/{name}/start`). */
  async startSprite(name: string, opts?: { cold?: boolean }): Promise<StartSpriteV2Result> {
    const events = await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/start`,
      opts ?? {},
      Math.max(this.timeoutMs, 120_000),
    )
    const resumedEvent = events.find((e) => e.type === 'sprite_resumed')
    if (resumedEvent) {
      return {
        status: String(resumedEvent.status ?? 'running'),
        from: typeof resumedEvent.from === 'string' ? resumedEvent.from : 'suspended',
        resumed: true,
      }
    }
    const startedEvent = [...events]
      .reverse()
      .find((e) => e.type === 'sprite_started' || e.status === 'running')
    return {
      status: String(startedEvent?.status ?? 'running'),
      from: typeof startedEvent?.from === 'string' ? startedEvent.from : undefined,
      resumed: Boolean(startedEvent?.resumed),
    }
  }

  /** Stops a Sprite (`POST /v1/sprites/{name}/stop`). */
  async stopSprite(
    name: string,
    opts?: { cold?: boolean; force?: boolean; shutdown_timeout_ms?: number },
  ): Promise<StopSpriteV2Result> {
    const events = await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/stop`,
      opts ?? {},
      Math.max(this.timeoutMs, 120_000),
    )
    const stopped = [...events].reverse().find((e) => e.type === 'sprite_stopped') ?? events.at(-1)
    return {
      status: String(stopped?.status ?? (opts?.cold ? 'stopped' : 'warm_stopped')),
      mode: typeof stopped?.mode === 'string' ? stopped.mode : undefined,
      reason: typeof stopped?.reason === 'string' ? stopped.reason : undefined,
    }
  }

  /** Suspends a Sprite, saving memory when supported or warm-stopping otherwise (`POST /v1/sprites/{name}/suspend`). */
  async suspendSprite(
    name: string,
    opts?: { force?: boolean; shutdown_timeout_ms?: number },
  ): Promise<StopSpriteV2Result> {
    const events = await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/suspend`,
      opts ?? {},
      Math.max(this.timeoutMs, 120_000),
    )
    const stopped = [...events].reverse().find((e) => e.type === 'sprite_stopped') ?? events.at(-1)
    return {
      status: String(stopped?.status ?? 'suspended'),
      mode: typeof stopped?.mode === 'string' ? stopped.mode : 'suspend',
      reason: typeof stopped?.reason === 'string' ? stopped.reason : undefined,
    }
  }

  /** Executes a command and collects all streamed text output (`POST /v1/sprites/{name}/exec`). */
  async exec(name: string, req: ExecV2Request): Promise<ExecV2Result> {
    const clampedTimeout =
      req.timeout_ms !== undefined
        ? Math.max(1, Math.min(SPRITES_EXEC_MAX_TIMEOUT_MS, Math.floor(req.timeout_ms)))
        : undefined
    const payload: ExecV2Request = {
      ...req,
      ...(clampedTimeout !== undefined ? { timeout_ms: clampedTimeout } : {}),
      stream: req.stream ?? true,
      max_output_bytes: req.max_output_bytes ?? SPRITES_EXEC_MAX_OUTPUT_BYTES,
    }
    const httpTimeout = (clampedTimeout ?? 30_000) + 15_000
    const response = await this.request('POST', `/v1/sprites/${encodeURIComponent(name)}/exec`, {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: Math.max(this.timeoutMs, httpTimeout),
    })

    let streamedStdout = ''
    let streamedStderr = ''
    let sawStdoutEvent = false
    let sawStderrEvent = false
    let finalEvent: Record<string, unknown> | undefined

    for await (const ev of streamEvents(response)) {
      if (ev.type === 'stdout' && typeof ev.data === 'string') {
        sawStdoutEvent = true
        streamedStdout +=
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64').toString('utf8') : ev.data
      } else if (ev.type === 'stderr' && typeof ev.data === 'string') {
        sawStderrEvent = true
        streamedStderr +=
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64').toString('utf8') : ev.data
      } else if (ev.type === 'exec') {
        finalEvent = ev
      }
    }

    const finalStdout =
      typeof finalEvent?.stdout === 'string'
        ? finalEvent.encoding === 'base64'
          ? Buffer.from(finalEvent.stdout, 'base64').toString('utf8')
          : finalEvent.stdout
        : ''
    const finalStderr =
      typeof finalEvent?.stderr === 'string'
        ? finalEvent.encoding === 'base64'
          ? Buffer.from(finalEvent.stderr, 'base64').toString('utf8')
          : finalEvent.stderr
        : ''

    return {
      stdout: sawStdoutEvent ? streamedStdout : finalStdout,
      stderr: sawStderrEvent ? streamedStderr : finalStderr,
      exitCode: typeof finalEvent?.exit_status === 'number' ? finalEvent.exit_status : 0,
      truncated: Boolean(finalEvent?.truncated),
    }
  }

  /**
   * Executes a command with `output_encoding: 'base64'` and collects exact stdout bytes
   * without UTF-8 loss or 1 MiB truncation.
   */
  async execBytes(
    name: string,
    req: Omit<ExecV2Request, 'output_encoding'>,
  ): Promise<ExecV2BytesResult> {
    const clampedTimeout =
      req.timeout_ms !== undefined
        ? Math.max(1, Math.min(SPRITES_EXEC_MAX_TIMEOUT_MS, Math.floor(req.timeout_ms)))
        : undefined
    const payload: ExecV2Request = {
      ...req,
      ...(clampedTimeout !== undefined ? { timeout_ms: clampedTimeout } : {}),
      output_encoding: 'base64',
      stream: true,
      max_output_bytes: req.max_output_bytes ?? SPRITES_EXEC_MAX_OUTPUT_BYTES,
    }
    const httpTimeout = (clampedTimeout ?? 30_000) + 15_000
    const response = await this.request('POST', `/v1/sprites/${encodeURIComponent(name)}/exec`, {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: Math.max(this.timeoutMs, httpTimeout),
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let sawStdoutEvent = false
    let sawStderrEvent = false
    let finalEvent: Record<string, unknown> | undefined

    for await (const ev of streamEvents(response)) {
      if (ev.type === 'stdout' && typeof ev.data === 'string') {
        sawStdoutEvent = true
        stdoutChunks.push(
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64') : Buffer.from(ev.data, 'utf8'),
        )
      } else if (ev.type === 'stderr' && typeof ev.data === 'string') {
        sawStderrEvent = true
        stderrChunks.push(
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64') : Buffer.from(ev.data, 'utf8'),
        )
      } else if (ev.type === 'exec') {
        finalEvent = ev
      }
    }

    const stdout = sawStdoutEvent
      ? Buffer.concat(stdoutChunks)
      : typeof finalEvent?.stdout === 'string'
        ? finalEvent.encoding === 'base64'
          ? Buffer.from(finalEvent.stdout, 'base64')
          : Buffer.from(finalEvent.stdout, 'utf8')
        : Buffer.alloc(0)

    const stderr = sawStderrEvent
      ? Buffer.concat(stderrChunks).toString('utf8')
      : typeof finalEvent?.stderr === 'string'
        ? finalEvent.encoding === 'base64'
          ? Buffer.from(finalEvent.stderr, 'base64').toString('utf8')
          : finalEvent.stderr
        : ''

    return {
      stdout: new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength),
      stderr,
      exitCode: typeof finalEvent?.exit_status === 'number' ? finalEvent.exit_status : 0,
    }
  }

  /**
   * Streams exact stdout bytes from a command as an `AsyncIterable<Uint8Array>`,
   * throwing if the command exits non-zero.
   *
   * @param name - Target sprite name.
   * @param req - Exec request options.
   * @yields {Uint8Array} Exact stdout byte chunks in stream order.
   */
  async *execStreamBytes(
    name: string,
    req: Omit<ExecV2Request, 'output_encoding' | 'stream'>,
  ): AsyncGenerator<Uint8Array> {
    const clampedTimeout =
      req.timeout_ms !== undefined
        ? Math.max(1, Math.min(SPRITES_EXEC_MAX_TIMEOUT_MS, Math.floor(req.timeout_ms)))
        : 300_000
    const payload: ExecV2Request = {
      ...req,
      timeout_ms: clampedTimeout,
      output_encoding: 'base64',
      stream: true,
      max_output_bytes: req.max_output_bytes ?? SPRITES_EXEC_MAX_OUTPUT_BYTES,
    }
    const response = await this.request('POST', `/v1/sprites/${encodeURIComponent(name)}/exec`, {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: Math.max(this.timeoutMs, clampedTimeout + 15_000),
    })

    const stderrChunks: Buffer[] = []
    let sawStdout = false
    let finalEvent: Record<string, unknown> | undefined

    for await (const ev of streamEvents(response)) {
      if (ev.type === 'stdout' && typeof ev.data === 'string') {
        sawStdout = true
        const buf =
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64') : Buffer.from(ev.data, 'utf8')
        if (buf.length > 0) yield new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      } else if (ev.type === 'stderr' && typeof ev.data === 'string') {
        stderrChunks.push(
          ev.encoding === 'base64' ? Buffer.from(ev.data, 'base64') : Buffer.from(ev.data, 'utf8'),
        )
      } else if (ev.type === 'exec') {
        finalEvent = ev
      }
    }

    const exitCode = typeof finalEvent?.exit_status === 'number' ? finalEvent.exit_status : 0
    if (exitCode !== 0) {
      const errText =
        stderrChunks.length > 0
          ? Buffer.concat(stderrChunks).toString('utf8')
          : typeof finalEvent?.stderr === 'string'
            ? finalEvent.encoding === 'base64'
              ? Buffer.from(finalEvent.stderr, 'base64').toString('utf8')
              : finalEvent.stderr
            : `exit code ${exitCode}`
      throw new Error(`Command failed (exit ${exitCode}): ${errText.trim()}`)
    }

    if (!sawStdout && typeof finalEvent?.stdout === 'string' && finalEvent.stdout.length > 0) {
      const buf =
        finalEvent.encoding === 'base64'
          ? Buffer.from(finalEvent.stdout, 'base64')
          : Buffer.from(finalEvent.stdout, 'utf8')
      if (buf.length > 0) yield new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
  }

  /** Signals a running exec session (`POST /v1/sprites/{name}/exec/{sessionId}/kill`). */
  async killExecSession(
    name: string,
    sessionId: string,
    signal: 'HUP' | 'INT' | 'QUIT' | 'KILL' | 'TERM' = 'TERM',
  ): Promise<void> {
    await this.request(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/exec/${encodeURIComponent(sessionId)}/kill`,
      {
        body: JSON.stringify({ signal }),
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }

  /**
   * Spawns a persistent interactive or streaming process over Sprites 2's WebSocket
   * `/v1/sprites/{name}/exec` endpoint, honoring PTY allocation and terminal resize.
   */
  async spawn(name: string, command: string, opts?: SpawnOptions): Promise<SpawnHandle> {
    const WsCtor = this.wsCtor
    if (!WsCtor) {
      throw new Error(
        'WebSocket is not available in this runtime — cannot spawn an interactive Sprites 2 session.',
      )
    }
    const wsBase = this.baseUrl.replace(/^http/i, (m) =>
      m.toLowerCase() === 'https' ? 'wss' : 'ws',
    )
    const params = new URLSearchParams()
    params.append('cmd', '/bin/sh')
    params.append('cmd', '-c')
    params.append('cmd', command)
    if (opts?.cwd) params.set('dir', opts.cwd)
    if (opts?.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        params.append('env', `${k}=${v}`)
      }
    }
    const isTty = Boolean(opts?.pty)
    if (opts?.pty) {
      params.set('tty', 'true')
      params.set('cols', String(opts.pty.cols))
      params.set('rows', String(opts.pty.rows))
    }

    const url = `${wsBase}/v1/sprites/${encodeURIComponent(name)}/exec?${params.toString()}`
    const ws = Reflect.construct(WsCtor, [url, { headers: this.authHeaders() }]) as WebSocket
    ws.binaryType = 'arraybuffer'

    const stdoutListeners: Array<(data: string) => void> = []
    const stderrListeners: Array<(data: string) => void> = []
    const closeListeners: Array<() => void> = []
    const decoder = new TextDecoder()
    let sessionId: string | undefined
    let closed = false

    const emitClose = (): void => {
      if (closed) return
      closed = true
      for (const cb of closeListeners) cb()
    }

    await new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        ws.removeEventListener('error', onError)
        resolve()
      }
      const onError = (event: Event): void => {
        ws.removeEventListener('open', onOpen)
        const errMsg =
          (event as { message?: string }).message ?? 'WebSocket connection to Sprites 2 exec failed'
        reject(new Error(errMsg))
      }
      ws.addEventListener('open', onOpen, { once: true })
      ws.addEventListener('error', onError, { once: true })
    })

    ws.addEventListener('message', (event: MessageEvent) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string
            session_id?: string
            exit_code?: number
          }
          if (msg.type === 'session_info' && typeof msg.session_id === 'string') {
            sessionId = msg.session_id
          } else if (msg.type === 'exit') {
            emitClose()
            ws.close()
          }
        } catch (_error) {
          // Non-JSON text frame in TTY mode goes to stdout.
          if (isTty) {
            for (const cb of stdoutListeners) cb(event.data)
          }
        }
        return
      }

      const bytes =
        event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : ArrayBuffer.isView(event.data)
            ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
            : null
      if (!bytes || bytes.length === 0) return

      if (isTty) {
        const text = decoder.decode(bytes, { stream: true })
        for (const cb of stdoutListeners) cb(text)
      } else {
        const streamId = bytes[0]
        const payload = bytes.subarray(1)
        if (streamId === 1) {
          const text = decoder.decode(payload, { stream: true })
          for (const cb of stdoutListeners) cb(text)
        } else if (streamId === 2) {
          const text = decoder.decode(payload, { stream: true })
          for (const cb of stderrListeners) cb(text)
        } else if (streamId === 3) {
          emitClose()
          ws.close()
        }
      }
    })

    ws.addEventListener('close', () => emitClose())

    const encoder = new TextEncoder()
    const handle: SpawnHandle = {
      write: (data: string) => {
        if (ws.readyState !== 1) return
        const encoded = encoder.encode(data)
        if (isTty) {
          ws.send(encoded)
        } else {
          const framed = new Uint8Array(encoded.length + 1)
          framed[0] = 0 // stdin stream byte
          framed.set(encoded, 1)
          ws.send(framed)
        }
      },
      onStdout: (cb: (data: string) => void) => {
        stdoutListeners.push(cb)
      },
      onStderr: (cb: (data: string) => void) => {
        stderrListeners.push(cb)
      },
      onClose: (cb: () => void) => {
        if (closed) {
          cb()
          return
        }
        closeListeners.push(cb)
      },
      kill: () => {
        if (sessionId) {
          void this.killExecSession(name, sessionId, 'TERM').catch((_error) => {
            // Best-effort remote signal; process may already have exited before close.
          })
        }
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close()
        }
        emitClose()
      },
      ...(isTty
        ? {
            resize: (size: { cols: number; rows: number }) => {
              if (ws.readyState !== 1) return
              ws.send(JSON.stringify({ type: 'resize', rows: size.rows, cols: size.cols }))
            },
          }
        : {}),
    }

    return handle
  }

  /** Writes raw bytes to a file (`PUT /v1/sprites/{name}/fs/write`, max 16 MiB). */
  async writeFile(
    name: string,
    path: string,
    data: string | Uint8Array,
    opts?: { mode?: string; mkdirParents?: boolean },
  ): Promise<{ path: string; size: number; mode: string }> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    if (bytes.byteLength > SPRITES_FS_WRITE_MAX_BYTES) {
      throw new SpritesApiError(
        `File payload (${bytes.byteLength} bytes) exceeds Sprites 2 fs/write limit (${SPRITES_FS_WRITE_MAX_BYTES} bytes).`,
        { statusCode: 413, code: 'payload_too_large' },
      )
    }
    const params = new URLSearchParams({
      path,
      mkdirParents: String(opts?.mkdirParents ?? true),
    })
    if (opts?.mode) params.set('mode', opts.mode)
    const response = await this.request(
      'PUT',
      `/v1/sprites/${encodeURIComponent(name)}/fs/write?${params.toString()}`,
      {
        body: bytes,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: Math.max(this.timeoutMs, 60_000),
      },
    )
    const text = await response.text()
    return text.trim()
      ? (JSON.parse(text) as { path: string; size: number; mode: string })
      : { path, size: bytes.byteLength, mode: opts?.mode ?? '0644' }
  }

  /** Reads a Sprite's network egress policy (`GET /v1/sprites/{name}/policy/network`). */
  async getNetworkPolicy(name: string): Promise<{ rules: PolicyRule[] }> {
    return this.requestJson<{ rules: PolicyRule[] }>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}/policy/network`,
    )
  }

  /** Replaces a Sprite's network egress policy (`POST /v1/sprites/{name}/policy/network`). */
  async updateNetworkPolicy(name: string, policy: { rules: PolicyRule[] }): Promise<void> {
    await this.requestJson(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/policy/network`,
      policy,
      Math.max(this.timeoutMs, 90_000),
    )
  }

  /** Clears a Sprite's network egress policy back to unrestricted (`DELETE /v1/sprites/{name}/policy/network`). */
  async deleteNetworkPolicy(name: string): Promise<void> {
    await this.request('DELETE', `/v1/sprites/${encodeURIComponent(name)}/policy/network`)
  }

  /** Creates a filesystem+services checkpoint (`POST /v1/sprites/{name}/checkpoint`). */
  async createCheckpoint(
    name: string,
    opts?: { id?: string; comment?: string },
  ): Promise<{ id: string }> {
    const events = await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/checkpoint`,
      opts ?? {},
      Math.max(this.timeoutMs, 120_000),
    )
    let id = opts?.id
    for (const ev of events) {
      if (typeof ev.id === 'string' && ev.id) {
        id = ev.id
      } else if (typeof ev.data === 'string') {
        const match = /\bID:\s*([A-Za-z0-9_.:-]+)/.exec(ev.data)
        if (match) id = match[1]
      }
    }
    if (!id) {
      throw new SpritesApiError('Checkpoint completed without returning a checkpoint ID', {
        statusCode: 502,
      })
    }
    return { id }
  }

  /** Lists checkpoints for a Sprite (`GET /v1/sprites/{name}/checkpoints`). */
  async listCheckpoints(name: string): Promise<SpriteV2Checkpoint[]> {
    const raw = await this.requestJson<SpriteV2Checkpoint[] | { items?: SpriteV2Checkpoint[] }>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}/checkpoints`,
    )
    if (Array.isArray(raw)) return raw
    return Array.isArray(raw.items) ? raw.items : []
  }

  /** Deletes one checkpoint (`DELETE /v1/sprites/{name}/checkpoints/{checkpointId}`). */
  async deleteCheckpoint(name: string, checkpointId: string): Promise<void> {
    await this.request(
      'DELETE',
      `/v1/sprites/${encodeURIComponent(name)}/checkpoints/${encodeURIComponent(checkpointId)}`,
    )
  }

  /** Restores a Sprite to a checkpoint (`POST /v1/sprites/{name}/checkpoints/{checkpointId}/restore`). */
  async restoreCheckpoint(name: string, checkpointId: string): Promise<void> {
    await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
      {},
      Math.max(this.timeoutMs, 120_000),
    )
  }

  /** Forks a Sprite checkpoint into a new independent Sprite (`POST /v1/sprites/{name}/fork`). */
  async forkSprite(sourceName: string, req: ForkSpriteV2Request): Promise<SpriteV2Record> {
    const events = await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(sourceName)}/fork`,
      req,
      Math.max(this.timeoutMs, 120_000),
    )
    const forkEvent = [...events].reverse().find((e) => e.type === 'fork' || e.sprite)
    if (!forkEvent) {
      throw new SpritesApiError('Empty response forking sprite', { statusCode: 502 })
    }
    return unwrapSprite(forkEvent)
  }

  /** Lists all named services on a Sprite (`GET /v1/sprites/{name}/services`). */
  async listServices(name: string): Promise<Record<string, SpriteV2ServiceRecord>> {
    const raw = await this.requestJson<{ data?: Record<string, SpriteV2ServiceRecord> }>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}/services`,
    )
    return raw.data ?? {}
  }

  /** Gets one named service with runtime state (`GET /v1/sprites/{name}/services/{serviceName}`). */
  async getService(name: string, serviceName: string): Promise<SpriteV2ServiceRecord> {
    const raw = await this.requestJson<{ data?: SpriteV2ServiceRecord } | SpriteV2ServiceRecord>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}`,
    )
    if ('data' in raw && raw.data) {
      return raw.data
    }
    return raw as SpriteV2ServiceRecord
  }

  /** Creates or replaces a named service (`PUT /v1/sprites/{name}/services/{serviceName}`). */
  async putService(
    name: string,
    serviceName: string,
    def: SpriteV2ServiceDefinition,
  ): Promise<SpriteV2Record | undefined> {
    const events = await this.requestEvents(
      'PUT',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}`,
      def,
      Math.max(this.timeoutMs, 60_000),
    )
    const last = events.at(-1)
    return last ? unwrapSprite(last) : undefined
  }

  /** Deletes a named service (`DELETE /v1/sprites/{name}/services/{serviceName}`). */
  async deleteService(name: string, serviceName: string): Promise<void> {
    await this.request(
      'DELETE',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}`,
    )
  }

  /** Starts a named service (`POST /v1/sprites/{name}/services/{serviceName}/start`). */
  async startService(name: string, serviceName: string): Promise<void> {
    await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}/start`,
    )
  }

  /** Stops a named service (`POST /v1/sprites/{name}/services/{serviceName}/stop`). */
  async stopService(name: string, serviceName: string): Promise<void> {
    await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}/stop`,
    )
  }

  /** Restarts a named service (`POST /v1/sprites/{name}/services/{serviceName}/restart`). */
  async restartService(name: string, serviceName: string): Promise<void> {
    await this.requestEvents(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}/restart`,
    )
  }

  /** Reads a Sprite's keep-awake lease (`GET /v1/sprites/{name}/keep-awake`). */
  async getKeepAwake(name: string): Promise<KeepAwakeV2Response> {
    return this.requestJson<KeepAwakeV2Response>(
      'GET',
      `/v1/sprites/${encodeURIComponent(name)}/keep-awake`,
    )
  }

  /** Holds a Sprite awake for up to 1 hour (`POST /v1/sprites/{name}/keep-awake`). */
  async setKeepAwake(
    name: string,
    req: { duration_ms?: number; until_ms?: number },
  ): Promise<KeepAwakeV2Response> {
    return this.requestJson<KeepAwakeV2Response>(
      'POST',
      `/v1/sprites/${encodeURIComponent(name)}/keep-awake`,
      req,
    )
  }

  /** Releases a Sprite's keep-awake lease (`DELETE /v1/sprites/{name}/keep-awake`). */
  async releaseKeepAwake(name: string): Promise<KeepAwakeV2Response> {
    return this.requestJson<KeepAwakeV2Response>(
      'DELETE',
      `/v1/sprites/${encodeURIComponent(name)}/keep-awake`,
    )
  }
}
