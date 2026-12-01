/**
 * PostgreSQL pool, connection and transaction adapters.
 * @module
 */
import type pg from 'pg'

import { getLogger } from '@molecule/api-bond'
import type {
  DatabaseConnection,
  DatabasePool,
  DatabaseTransaction,
  QueryResult,
} from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'

import { onFailure, reportFailure } from './failures.js'

/** Return the final result from the driver's simple or extended query protocol. */
async function query<T>(
  driver: pg.Pool | pg.PoolClient,
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  const response = await driver.query<T & pg.QueryResultRow>(text, values).catch(onFailure('query'))
  // With the simple protocol pg returns an array for a multi-statement string.
  const result: pg.QueryResult<T & pg.QueryResultRow> | undefined = Array.isArray(response)
    ? response.at(-1)
    : response
  if (!result) return { rows: [], rowCount: null, fields: [] }
  return {
    rows: result.rows as T[],
    rowCount: result.rowCount,
    fields: result.fields?.map((field) => ({ name: field.name, dataTypeID: field.dataTypeID })),
  }
}

/** Install transport listeners for the entire checkout, including between transaction queries. */
async function checkout(pool: pg.Pool): Promise<{
  client: pg.PoolClient
  connection: DatabaseConnection
  release: (discard?: boolean) => void
}> {
  const client = await pool.connect().catch(onFailure('connect'))
  const listeners = new Set<(error: Error) => void>()
  let connectionLoss: Error | undefined
  let released = false
  let pending = 0
  const onError = (error: Error): void => {
    reportFailure('connectionLoss', error)
    connectionLoss ??= error
    for (const listener of [...listeners]) listener(error)
  }
  const onEnd = (): void => onError(new Error('PostgreSQL connection ended'))
  client.on('error', onError)
  client.on('end', onEnd)

  const release = (discard = false): void => {
    if (released) return
    released = true
    listeners.clear()
    client.removeListener?.('error', onError)
    client.removeListener?.('end', onEnd)
    const status = client.getTransactionStatus()
    client.release(
      connectionLoss ?? (discard || pending > 0 || status === 'T' || status === 'E' || undefined),
    )
  }
  const connection: DatabaseConnection = {
    async query<T>(text: string, values?: unknown[]) {
      if (released) throw new Error('PostgreSQL: query on a released connection')
      pending++
      try {
        return await query<T>(client, text, values)
      } finally {
        pending--
      }
    },
    onConnectionLoss(listener) {
      if (connectionLoss) listener(connectionLoss)
      else listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    release,
  }
  return { client, connection, release }
}

/** Adapt the driver pool to the database bond contract. */
export function wrapPool(pgPool: pg.Pool): DatabasePool {
  pgPool.on('connect', (client: pg.PoolClient) => {
    client
      .query("SET statement_timeout = '30s'; SET idle_in_transaction_session_timeout = '60s';")
      .catch((error: Error) => {
        reportFailure('configure', error)
        getLogger().warn('Failed to set statement timeouts on new database connection', { error })
      })
  })
  pgPool.on('error', (error: Error) => {
    reportFailure('connectionLoss', error)
    getLogger().error('Unexpected error on idle database client', error.message)
  })
  const ownTransactions = new WeakSet<DatabaseTransaction>()
  const ensureIndependentCheckout = (): void => {
    const active = getActiveTransaction()
    if (active && ownTransactions.has(active)) {
      throw new Error(
        'PostgreSQL: use pool.query() inside withTransaction(); nested checkouts would leave the transaction',
      )
    }
  }
  return {
    async query<T>(text: string, values?: unknown[]) {
      const active = getActiveTransaction()
      if (active && ownTransactions.has(active)) return active.query<T>(text, values)
      const { connection, client } = await checkout(pgPool)
      try {
        const result = await connection.query<T>(text, values)
        const status = client.getTransactionStatus()
        if (status === 'T' || status === 'E') {
          throw new Error('Use pool.connect() or withTransaction() for a PostgreSQL transaction')
        }
        return result
      } finally {
        connection.release()
      }
    },
    async connect() {
      ensureIndependentCheckout()
      return (await checkout(pgPool)).connection
    },
    async transaction() {
      ensureIndependentCheckout()
      const { client, connection, release } = await checkout(pgPool)
      try {
        await client.query('BEGIN')
      } catch (error) {
        release(true)
        reportFailure('begin', error)
        throw error
      }

      let outcome: 'COMMIT' | 'ROLLBACK' | undefined
      let completion: Promise<void> = Promise.resolve()
      const send = async (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        try {
          const result = await client.query(command)
          if (command === 'COMMIT' && result.command === 'ROLLBACK') {
            throw new Error('PostgreSQL rolled back an aborted transaction during commit')
          }
        } catch (error) {
          release(true)
          reportFailure(command.toLowerCase(), error)
          throw error
        }
        release()
      }
      const finish = (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        if (outcome === command) return completion
        if (outcome && command === 'COMMIT')
          return Promise.reject(new Error('PostgreSQL: transaction was rolled back'))
        if (outcome)
          return completion.catch((_error) => {
            // A cleanup rollback after commit waits for the already-reported commit outcome.
          })
        outcome = command
        completion = send(command)
        return completion
      }
      const tx: DatabaseTransaction = {
        ...connection,
        async query<T>(text: string, values?: unknown[]) {
          if (outcome) throw new Error('PostgreSQL: query on a finished transaction')
          return connection.query<T>(text, values)
        },
        release() {
          if (outcome) return
          outcome = 'ROLLBACK'
          release(true)
        },
        commit: () => finish('COMMIT'),
        rollback: () => finish('ROLLBACK'),
      }
      ownTransactions.add(tx)
      return tx
    },
    async end() {
      ensureIndependentCheckout()
      await pgPool.end().catch(onFailure('end'))
    },
    stats: () => ({
      total: pgPool.totalCount,
      idle: pgPool.idleCount,
      waiting: pgPool.waitingCount,
    }),
  }
}
