/**
 * File-based implementation of `AuditProvider`.
 *
 * Stores audit entries as newline-delimited JSON (NDJSON) files on disk.
 * Supports log file rotation, querying with filtering/pagination, and
 * exporting records as CSV or JSON. Ideal for development, testing, or
 * single-instance deployments without a database dependency.
 *
 * @module
 */

import { constants } from 'node:fs'
import { appendFile, open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  AuditEntry,
  AuditExportFormat,
  AuditProvider,
  AuditQuery,
  AuditRecord,
  PaginatedResult,
} from '@molecule/api-audit'

import type { FileAuditConfig } from './types.js'

/** Default directory for audit log files. */
const DEFAULT_DIRECTORY = './audit-logs'

/** Default max file size in bytes (10 MB). */
const DEFAULT_MAX_FILE_SIZE = 10_485_760

/** Default file name prefix. */
const DEFAULT_PREFIX = 'audit'

/**
 * Checks whether an audit record matches the given query filters.
 *
 * @param record - The audit record to test.
 * @param query - The query filters.
 * @returns `true` if the record matches all specified filters.
 */
const matchesQuery = (record: AuditRecord, query: AuditQuery): boolean => {
  if (query.actor && record.actor !== query.actor) return false
  if (query.action && record.action !== query.action) return false
  if (query.resource && record.resource !== query.resource) return false
  if (query.resourceId && record.resourceId !== query.resourceId) return false
  if (query.startDate && record.timestamp < query.startDate) return false
  if (query.endDate && record.timestamp > query.endDate) return false
  return true
}

/**
 * Escapes a string value for safe inclusion in a CSV field.
 *
 * @param value - The value to escape.
 * @returns The escaped CSV field string.
 */
const escapeCsv = (value: string): string => {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/**
 * Serialized JSON shape for an audit record stored on disk.
 */
interface SerializedRecord {
  id: string
  actor: string
  action: string
  resource: string
  resourceId?: string
  details?: Record<string, unknown>
  ip?: string
  userAgent?: string
  timestamp: string
}

/**
 * Deserializes a JSON object from disk into an `AuditRecord`.
 *
 * @param raw - The serialized record.
 * @returns The deserialized `AuditRecord`.
 */
const deserialize = (raw: SerializedRecord): AuditRecord => {
  return {
    ...raw,
    timestamp: new Date(raw.timestamp),
  }
}

/**
 * Creates a file-based audit provider.
 *
 * @param config - Optional provider configuration.
 * @returns An `AuditProvider` backed by NDJSON files on disk.
 */
export const createProvider = (config?: FileAuditConfig): AuditProvider => {
  const directory = config?.directory ?? DEFAULT_DIRECTORY
  const maxFileSize = config?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE
  const filePrefix = config?.filePrefix ?? DEFAULT_PREFIX
  const noFollow = constants.O_NOFOLLOW ?? 0
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(filePrefix)) {
    throw new TypeError('Audit file prefix must be a name without path separators.')
  }
  if (!Number.isSafeInteger(maxFileSize) || maxFileSize < 1) {
    throw new RangeError('Audit log rotation size must be positive.')
  }
  let currentFile: { date: string; path: string } | undefined
  let pendingWrite = Promise.resolve()

  /**
   * Returns the path for the current log file.
   *
   * @param date - The date of the record being appended.
   * @returns The path to the current log file.
   */
  const getCurrentFilePath = (date: string): string =>
    currentFile?.date === date ? currentFile.path : join(directory, `${filePrefix}-${date}.ndjson`)

  /**
   * Determines the file path to write the next entry to, rotating
   * if the current file exceeds `maxFileSize`.
   *
   * @param date - The date of the record being appended.
   * @param length - The record size in bytes.
   * @returns The file path to append to.
   */
  const getWriteFilePath = async (date: string, length: number): Promise<string> => {
    const filePath = getCurrentFilePath(date)
    try {
      const stats = await stat(filePath)
      if (stats.size > 0 && stats.size + length > maxFileSize) {
        return join(
          directory,
          `${filePrefix}-${date}-${Date.now()}${process.hrtime.bigint()}.ndjson`,
        )
      }
    } catch (_error) {
      // File doesn't exist yet — use the default path; ignore is safe here.
    }
    return filePath
  }

  /**
   * Lists all NDJSON audit log files in the directory, sorted newest first.
   *
   * @returns Array of full file paths.
   */
  const listLogFiles = async (): Promise<string[]> => {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      const logFiles = entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter((f) => f.startsWith(filePrefix) && f.endsWith('.ndjson'))
        .sort()
        .reverse()
      return logFiles.map((f) => join(directory, f))
    } catch (_error) {
      // Directory doesn't exist yet — treat as empty log set; ignore is safe here.
      return []
    }
  }

  /**
   * Reads all records from all log files matching the query.
   *
   * @param query - The query filters.
   * @returns Array of matching audit records sorted newest first.
   */
  const readAllRecords = async (query: AuditQuery): Promise<AuditRecord[]> => {
    const files = await listLogFiles()
    const records: AuditRecord[] = []

    for (const filePath of files) {
      try {
        const file = await open(filePath, constants.O_RDONLY | noFollow)
        try {
          const content = await file.readFile('utf-8')
          for (const line of content.split('\n')) {
            if (!line) continue
            try {
              const raw = JSON.parse(line) as SerializedRecord
              const record = deserialize(raw)
              if (
                typeof record.id === 'string' &&
                typeof record.actor === 'string' &&
                typeof record.action === 'string' &&
                typeof record.resource === 'string' &&
                Number.isFinite(record.timestamp.getTime()) &&
                matchesQuery(record, query)
              ) {
                records.push(record)
              }
            } catch (_error) {
              // An incomplete line does not invalidate the rest of the file.
            }
          }
        } finally {
          await file.close()
        }
      } catch (_error) {
        // Skip unreadable or corrupt log files; ignore is safe — other files still load.
      }
    }

    // Sort newest first
    records.sort(
      (a, b) =>
        b.timestamp.getTime() - a.timestamp.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    )
    return records
  }

  return {
    async log(entry: AuditEntry): Promise<void> {
      const record: SerializedRecord = {
        id: crypto.randomUUID(),
        actor: entry.actor,
        action: entry.action,
        resource: entry.resource,
        ...(entry.resourceId !== undefined && { resourceId: entry.resourceId }),
        ...(entry.details !== undefined && { details: entry.details }),
        ...(entry.ip !== undefined && { ip: entry.ip }),
        ...(entry.userAgent !== undefined && { userAgent: entry.userAgent }),
        timestamp: new Date().toISOString(),
      }
      const line = Buffer.from(JSON.stringify(record) + '\n')
      const date = record.timestamp.slice(0, 10)
      const write = pendingWrite.then(async () => {
        const filePath = await getWriteFilePath(date, line.byteLength)
        await appendFile(filePath, line, {
          flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollow,
          mode: 0o600,
        })
        currentFile = { date, path: filePath }
      })
      pendingWrite = write.catch((_error) => {
        // The caller receives this write's error. Leave the queue available to future writes.
      })
      await write
    },

    async query(queryOptions: AuditQuery): Promise<PaginatedResult<AuditRecord>> {
      const page = queryOptions.page ?? 1
      const perPage = queryOptions.perPage ?? 20

      const allRecords = await readAllRecords(queryOptions)
      const total = allRecords.length
      const offset = (page - 1) * perPage
      const data = allRecords.slice(offset, offset + perPage)

      return {
        data,
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      }
    },

    async export(queryOptions: AuditQuery, format: AuditExportFormat): Promise<Buffer> {
      const allRecords = await readAllRecords(queryOptions)

      if (format === 'json') {
        return Buffer.from(JSON.stringify(allRecords, null, 2), 'utf-8')
      }

      // CSV format
      const headers = [
        'id',
        'actor',
        'action',
        'resource',
        'resourceId',
        'details',
        'ip',
        'userAgent',
        'timestamp',
      ]
      const lines = [headers.join(',')]

      for (const record of allRecords) {
        const row = [
          escapeCsv(record.id),
          escapeCsv(record.actor),
          escapeCsv(record.action),
          escapeCsv(record.resource),
          escapeCsv(record.resourceId ?? ''),
          escapeCsv(record.details ? JSON.stringify(record.details) : ''),
          escapeCsv(record.ip ?? ''),
          escapeCsv(record.userAgent ?? ''),
          escapeCsv(record.timestamp.toISOString()),
        ]
        lines.push(row.join(','))
      }

      return Buffer.from(lines.join('\n'), 'utf-8')
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: AuditProvider | null = null

/**
 * Default file audit provider instance. Lazily initializes on first
 * property access with default options.
 */
export const provider: AuditProvider = new Proxy({} as AuditProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
