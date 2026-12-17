/**
 * One Hrana stream: a server-side SQLite connection addressed by a baton.
 *
 * Requests on a stream are strictly serial (each response hands back the baton
 * the next request must send), so every call queues behind the previous one —
 * concurrent `query()` calls inside one transaction (`Promise.all([...])`) run
 * one after another instead of racing a stale baton.
 *
 * @module
 */

import { executePipeline, TURSO_PIPELINE_PATH, type TursoEndpoint } from './client.js'
import { TursoProtocolError, TursoSqlError } from './errors.js'
import { reportTursoFailure } from './telemetry.js'
import type {
  HranaError,
  HranaPipelineResponse,
  HranaStmtResult,
  HranaStreamRequest,
  HranaStreamResult,
  HranaValue,
} from './types.js'

/** The pragma every stream starts with when foreign keys are enforced. */
export const FOREIGN_KEYS_PRAGMA = 'PRAGMA foreign_keys = ON'

/** One statement to run on a stream. */
export interface StreamStep {
  /** The SQL text (one statement, `?` placeholders). */
  sql: string
  /** Its encoded positional arguments. */
  args: HranaValue[]
}

/** What one statement on a stream produced: a result, or the server's error. */
export type StepOutcome = { ok: true; result: HranaStmtResult } | { ok: false; error: HranaError }

/** The error a request on a stream that is no longer open fails with. */
const STREAM_ENDED =
  'The Turso stream has ended: the server closes a stream after an HTTP error or a few seconds idle, which rolls back its open transaction. Keep transactions short, and retry the whole unit of work.'

/**
 * Converts one pipeline result for an `execute` request into an outcome.
 * @param result - The pipeline result.
 * @returns The outcome.
 */
function toOutcome(result: HranaStreamResult): StepOutcome {
  if (result.type === 'error') return { ok: false, error: result.error }
  if (result.response.type !== 'execute') {
    throw new TursoProtocolError('an execute request got a non-execute response')
  }
  return { ok: true, result: result.response.result }
}

/**
 * A serial Hrana stream. Nothing is sent until the first `execute()`, so a
 * connection that is checked out and released unused costs no request.
 */
export class HranaStream {
  #baton: string | null = null
  #pipelineUrl: string | undefined
  #started = false
  #state: 'open' | 'closed' | 'ended' = 'open'
  #tail: Promise<void> = Promise.resolve()
  readonly #resolveEndpoint: () => TursoEndpoint
  readonly #foreignKeys: boolean

  /**
   * Creates a stream. No request is sent until the first `execute()`.
   * @param resolveEndpoint - Resolves the endpoint (reads the environment) for each request.
   * @param foreignKeys - Whether the stream's first request starts with `PRAGMA foreign_keys = ON`.
   */
  constructor(resolveEndpoint: () => TursoEndpoint, foreignKeys: boolean) {
    this.#resolveEndpoint = resolveEndpoint
    this.#foreignKeys = foreignKeys
  }

  /**
   * Runs `steps` on the stream, in order, after every earlier call has finished.
   * When `close` is set the same request closes the stream, which also rolls
   * back any transaction still open on it.
   *
   * @param steps - The statements to run.
   * @param operation - The operation name telemetry records.
   * @param close - Whether to close the stream in the same request.
   * @returns One outcome per step.
   */
  execute(steps: StreamStep[], operation: string, close = false): Promise<StepOutcome[]> {
    const result = this.#tail.then(() => this.#send(steps, operation, close))
    this.#tail = result.then(
      () => undefined,
      (_error) => undefined, // The caller of `execute` receives the error; the queue just moves on.
    )
    return result
  }

  /**
   * Rolls back whatever transaction is open on the stream and closes it, after
   * every earlier call has finished. A stream that never reached the server, or
   * that is already closed or ended, sends nothing. The ROLLBACK's own outcome is
   * not checked: SQLite answers "no transaction is active" when there was none
   * (or a constraint's ON CONFLICT ROLLBACK already ended it), and the close in
   * the same request ends the connection's transaction either way.
   *
   * @param operation - The operation name telemetry records.
   * @returns Resolves once the stream is closed.
   */
  rollbackAndClose(operation: string): Promise<void> {
    const result = this.#tail.then(async () => {
      if (this.#state !== 'open') return
      if (!this.#started) {
        this.#state = 'closed'
        return
      }
      await this.#send([{ sql: 'ROLLBACK', args: [] }], operation, true)
    })
    this.#tail = result.then(
      () => undefined,
      (_error) => undefined, // The caller receives the error; the queue just moves on.
    )
    return result
  }

  /**
   * Sends one request on the stream.
   * @param steps - The statements to run.
   * @param operation - The operation name telemetry records.
   * @param close - Whether to close the stream in the same request.
   * @returns One outcome per step.
   */
  async #send(steps: StreamStep[], operation: string, close: boolean): Promise<StepOutcome[]> {
    if (this.#state !== 'open') throw new Error(STREAM_ENDED)
    const endpoint = this.#resolveEndpoint()
    const pragma = !this.#started && this.#foreignKeys
    const requests: HranaStreamRequest[] = []
    if (pragma) {
      requests.push({
        type: 'execute',
        stmt: { sql: FOREIGN_KEYS_PRAGMA, args: [], want_rows: false },
      })
    }
    for (const step of steps) {
      requests.push({ type: 'execute', stmt: { sql: step.sql, args: step.args, want_rows: true } })
    }
    if (close) requests.push({ type: 'close' })
    this.#started = true

    let response: HranaPipelineResponse
    try {
      response = await executePipeline(
        endpoint,
        { baton: this.#baton, requests },
        operation,
        this.#pipelineUrl,
      )
    } catch (error) {
      // An HTTP error invalidates the stream (Hrana spec), and after a network
      // failure its state is unknown: never send its baton again.
      this.#state = close ? 'closed' : 'ended'
      throw error
    }

    this.#baton = response.baton
    if (response.base_url) {
      this.#pipelineUrl = `${response.base_url.replace(/\/+$/, '')}${TURSO_PIPELINE_PATH}`
    }
    if (close) this.#state = 'closed'
    else if (response.baton === null) this.#state = 'ended'

    const offset = pragma ? 1 : 0
    if (pragma) {
      const first = toOutcome(response.results[0])
      if (!first.ok) {
        const error = new TursoSqlError(first.error, FOREIGN_KEYS_PRAGMA)
        reportTursoFailure(operation, error.code ?? 'TursoSqlError')
        throw error
      }
    }
    return steps.map((_, index) => toOutcome(response.results[offset + index]))
  }
}
