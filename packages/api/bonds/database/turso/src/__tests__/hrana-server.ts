/**
 * An in-process Hrana v2 HTTP server backed by a real SQLite engine
 * (`node:sqlite`), for tests: it answers `POST /v2/pipeline` through a stubbed
 * global `fetch`, so the bond's real request building, baton handling and
 * response decoding run against real SQL semantics with no network.
 *
 * What it reproduces from libSQL's server (sqld):
 * - batons: a request with `baton: null` opens a stream; every response hands
 *   back a fresh baton; an unknown or stale baton is an HTTP 400 that ends the
 *   stream; `close` ends it and rolls back its open transaction;
 * - one connection per stream: a transaction a stream opened blocks writes from
 *   every other stream (`SQLITE_BUSY`), and foreign keys start OFF on each new
 *   stream, as SQLite's per-connection default;
 * - errors: SQLite failures come back as sqld formats them — the PRIMARY code
 *   (`SQLITE_CONSTRAINT`) and `SQLite error: <message>`;
 * - optional `base_url` stickiness, bearer-token auth, and server-side expiry.
 */

import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'

import type { HranaPipelineRequest, HranaStmt, HranaStreamResult, HranaValue } from '../types.js'

/** One request the server received. */
export interface ReceivedRequest {
  url: string
  method: string
  headers: Record<string, string>
  redirect: RequestRedirect | undefined
  hasSignal: boolean
  body: HranaPipelineRequest
}

/** Options for {@link createHranaServer}. */
export interface HranaServerOptions {
  /** The token `Authorization: Bearer …` must carry (`undefined` accepts any request). */
  token?: string
  /** When set, new streams answer with this `base_url` and later requests must use it. */
  stickyBaseUrl?: string
}

/** Primary SQLite result codes by number, as sqld names them. */
const PRIMARY_CODES: Record<number, string> = {
  1: 'SQLITE_ERROR',
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  19: 'SQLITE_CONSTRAINT',
  20: 'SQLITE_MISMATCH',
  25: 'SQLITE_RANGE',
}

interface Stream {
  id: number
  baton: string
}

/** Converts a Hrana argument to a value node:sqlite binds. */
function toInput(value: HranaValue): SQLInputValue {
  switch (value.type) {
    case 'null':
      return null
    case 'integer':
      return BigInt(value.value)
    case 'float':
      return value.value
    case 'text':
      return value.value
    case 'blob':
      return new Uint8Array(Buffer.from(value.base64, 'base64'))
  }
}

/** Converts a value node:sqlite returned (bigints on) to a Hrana value. */
function toHrana(value: SQLOutputValue): HranaValue {
  if (value === null) return { type: 'null' }
  if (typeof value === 'bigint') return { type: 'integer', value: value.toString() }
  if (typeof value === 'number') return { type: 'float', value }
  if (typeof value === 'string') return { type: 'text', value }
  return { type: 'blob', base64: Buffer.from(value).toString('base64') }
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Creates the fake server. Call `close()` when done. */
export function createHranaServer(options: HranaServerOptions = {}) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  const streams = new Map<string, Stream>()
  const requests: ReceivedRequest[] = []
  let nextStream = 1
  let nextBaton = 1
  let txOwner: number | null = null

  const issueBaton = (stream: Stream): string => {
    streams.delete(stream.baton)
    stream.baton = `baton-${stream.id}-${nextBaton++}`
    streams.set(stream.baton, stream)
    return stream.baton
  }

  const endStream = (stream: Stream): void => {
    streams.delete(stream.baton)
    if (txOwner === stream.id) {
      if (db.isTransaction) db.exec('ROLLBACK')
      txOwner = null
    }
  }

  const execute = (stream: Stream, stmt: HranaStmt): HranaStreamResult => {
    if (txOwner !== null && txOwner !== stream.id) {
      return {
        type: 'error',
        error: { message: 'SQLite error: database is locked', code: 'SQLITE_BUSY' },
      }
    }
    try {
      const statement = db.prepare(stmt.sql)
      statement.setReadBigInts(true)
      statement.setReturnArrays(true)
      const args = (stmt.args ?? []).map(toInput)
      const columns = statement.columns()
      const changesBefore = db.prepare('SELECT total_changes() AS n').get()?.n
      let rows: HranaValue[][] = []
      if (columns.length > 0) {
        const raw = statement.all(...args) as unknown as SQLOutputValue[][]
        rows = stmt.want_rows === false ? [] : raw.map((row) => row.map(toHrana))
      } else {
        statement.run(...args)
      }
      const changes =
        Number(db.prepare('SELECT total_changes() AS n').get()?.n) - Number(changesBefore)
      const rowid = db.prepare('SELECT last_insert_rowid() AS id').get()?.id
      if (db.isTransaction) txOwner = stream.id
      else if (txOwner === stream.id) txOwner = null
      return {
        type: 'ok',
        response: {
          type: 'execute',
          result: {
            cols: columns.map((column) => ({ name: column.name, decltype: column.type })),
            rows,
            affected_row_count: changes,
            last_insert_rowid: rowid === undefined || rowid === null ? null : String(rowid),
          },
        },
      }
    } catch (error) {
      if (db.isTransaction) txOwner = stream.id
      else if (txOwner === stream.id) txOwner = null
      const failure = error as Error & { errcode?: number }
      const primary = PRIMARY_CODES[(failure.errcode ?? 1) & 0xff] ?? 'SQLITE_UNKNOWN'
      return {
        type: 'error',
        error: { message: `SQLite error: ${failure.message}`, code: primary },
      }
    }
  }

  const handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = JSON.parse(String(init?.body)) as HranaPipelineRequest
    requests.push({
      url,
      method: init?.method ?? 'GET',
      headers,
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
      body,
    })

    if (options.token !== undefined && headers.authorization !== `Bearer ${options.token}`) {
      return json(401, { error: 'Unauthorized: `The JWT is invalid`' })
    }
    if (!url.endsWith('/v2/pipeline'))
      return new Response('<html>Not Found</html>', { status: 404 })

    let stream: Stream
    let fresh = false
    if (body.baton === null) {
      stream = { id: nextStream++, baton: '' }
      fresh = true
      if (txOwner === null) db.exec('PRAGMA foreign_keys = OFF')
    } else {
      const found = streams.get(body.baton)
      if (!found)
        return json(400, {
          message: 'The stream has expired due to inactivity',
          code: 'STREAM_EXPIRED',
        })
      if (options.stickyBaseUrl && !url.startsWith(options.stickyBaseUrl)) {
        endStream(found)
        return json(400, {
          message: 'Stream request reached the wrong server',
          code: 'STREAM_NOT_FOUND',
        })
      }
      stream = found
    }

    const results: HranaStreamResult[] = []
    let closed = false
    for (const request of body.requests) {
      if (closed) {
        results.push({
          type: 'error',
          error: { message: 'The stream is closed', code: 'STREAM_CLOSED' },
        })
      } else if (request.type === 'close') {
        endStream(stream)
        closed = true
        results.push({ type: 'ok', response: { type: 'close' } })
      } else {
        results.push(execute(stream, request.stmt))
      }
    }

    const baton = closed ? null : issueBaton(stream)
    return json(200, {
      baton,
      base_url: fresh && !closed && options.stickyBaseUrl ? options.stickyBaseUrl : null,
      results,
    })
  }

  return {
    db,
    requests,
    handle,
    /** Number of streams currently open on the server. */
    openStreams: (): number => streams.size,
    /** Ends every open stream as if it had been idle too long. */
    expireAll: (): void => {
      for (const stream of [...streams.values()]) endStream(stream)
    },
    close: (): void => {
      if (db.isOpen) db.close()
    },
  }
}

/** The fake server's type. */
export type HranaServer = ReturnType<typeof createHranaServer>
