/**
 * Pure service-layer helpers for firmware versions and OTA rollouts.
 * Reusable outside of HTTP contexts (background jobs, automation runs).
 *
 * @module
 */

import {
  count,
  create,
  type DatabasePool,
  findById,
  findMany,
  getPool,
  hasPool,
  query,
  updateById,
  updateMany,
  withTransaction,
} from '@molecule/api-database'
import type * as ApiRealtime from '@molecule/api-realtime'

let cachedRealtimeModule: Promise<typeof ApiRealtime | null> | null = null

/** Load optional `@molecule/api-realtime` once when installed. */
async function getOptionalRealtime(): Promise<typeof ApiRealtime | null> {
  if (!cachedRealtimeModule) {
    cachedRealtimeModule = import('@molecule/api-realtime').catch((_error) => null)
  }
  return cachedRealtimeModule
}

import type {
  FirmwareRolloutRow,
  FirmwareUpdateTaskRow,
  FirmwareVersionRow,
  RolloutStrategy,
  RolloutTaskStatus,
} from './types.js'

const FW_TABLE = 'firmware_versions'
const ROLLOUT_TABLE = 'firmware_rollouts'
const TASK_TABLE = 'firmware_update_tasks'
const DEVICE_TABLE = 'iot_devices'
const COMMAND_TABLE = 'device_commands'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const rowLockSupport = new WeakMap<DatabasePool, Promise<boolean>>()

/** Detect the database locking syntax once per pool. */
function supportsRowLocks(pool: DatabasePool): Promise<boolean> {
  const cached = rowLockSupport.get(pool)
  if (cached) return cached
  const detection = pool.query('SELECT version()').then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && /no such function: version/i.test(error.message)) return false
      rowLockSupport.delete(pool)
      throw error
    },
  )
  rowLockSupport.set(pool, detection)
  return detection
}

/** Serialize writes to an owned firmware version or rollout. */
async function withFirmwareLock<T>(
  table: typeof FW_TABLE | typeof ROLLOUT_TABLE,
  id: string,
  owner: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!hasPool() || !getPool().transaction) return work()
  const rowLocks = await supportsRowLocks(getPool())
  return withTransaction(async () => {
    if (rowLocks) {
      await query(`SELECT "id" FROM "${table}" WHERE "id" = $1 AND "owner_id" = $2 FOR UPDATE`, [
        id,
        owner,
      ])
    } else {
      // Obtain SQLite's writer lock without modifying any rows.
      await query(`UPDATE "${table}" SET "updated_at" = "updated_at" WHERE 1 = 0`)
    }
    return work()
  })
}

/** Use the numeric wire representation regardless of the SQL driver's bigint mode. */
function firmwareRecord(row: FirmwareVersionRow): FirmwareVersionRow {
  return { ...row, file_size: Number(row.file_size) }
}

/** Restore the JSON device list returned by SQLite or PostgreSQL. */
function rolloutRecord(row: FirmwareRolloutRow): FirmwareRolloutRow {
  let devices = row.device_ids
  if (typeof devices === 'string') {
    try {
      devices = JSON.parse(devices) as unknown
    } catch (_error) {
      devices = []
    }
  }
  return { ...row, device_ids: Array.isArray(devices) ? devices : [] }
}

/** Whether a string is a syntactically valid UUID. */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

/** Owner-scoped firmware list. */
export async function listFirmwareForOwner(
  userId: string,
  filters: {
    device_type?: string
    status?: string
    page?: number
    limit?: number
  } = {},
): Promise<FirmwareVersionRow[]> {
  const where: Array<{ field: string; operator: '='; value: unknown }> = [
    { field: 'owner_id', operator: '=', value: userId },
  ]
  if (filters.device_type) {
    where.push({ field: 'device_type', operator: '=', value: filters.device_type })
  }
  if (filters.status) where.push({ field: 'status', operator: '=', value: filters.status })
  const limit = filters.limit ?? 50
  const page = filters.page ?? 1
  const rows = await findMany<FirmwareVersionRow>(FW_TABLE, {
    where,
    orderBy: [{ field: 'created_at', direction: 'desc' }],
    limit,
    offset: (page - 1) * limit,
  })
  return rows.map(firmwareRecord)
}

/** Owner-scoped firmware read — null when missing or not owned. */
export async function getFirmwareForOwner(
  userId: string,
  id: string,
): Promise<FirmwareVersionRow | null> {
  if (!isUuid(id)) return null
  const row = await findById<FirmwareVersionRow>(FW_TABLE, id.toLowerCase())
  if (!row || row.owner_id !== userId) return null
  return firmwareRecord(row)
}

/** Create a draft firmware version. */
export async function createFirmwareForOwner(
  userId: string,
  input: {
    version: string
    device_type: string
    release_notes?: string
    download_url?: string | null
    checksum?: string | null
    file_size?: number
  },
): Promise<FirmwareVersionRow | null> {
  const result = await create<FirmwareVersionRow>(FW_TABLE, {
    owner_id: userId,
    version: input.version,
    device_type: input.device_type,
    release_notes: input.release_notes ?? '',
    download_url: input.download_url ?? null,
    checksum: input.checksum ?? null,
    file_size: input.file_size ?? 0,
    status: 'draft',
    released_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  })
  return result.data ? firmwareRecord(result.data) : null
}

/** Patch a firmware version owned by the user. */
export async function updateFirmwareForOwner(
  userId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<FirmwareVersionRow | null> {
  const existing = await getFirmwareForOwner(userId, id)
  if (!existing) return null
  const mutable = ['release_notes', 'download_url', 'checksum', 'file_size', 'status']
  const changes = Object.fromEntries(Object.entries(patch).filter(([key]) => mutable.includes(key)))
  const result = await updateById<FirmwareVersionRow>(FW_TABLE, existing.id, {
    ...changes,
    updated_at: new Date(),
  })
  return result.data ? firmwareRecord(result.data) : null
}

/** Flip a firmware version to published + stamp `released_at`. */
export async function publishFirmwareForOwner(
  userId: string,
  id: string,
): Promise<FirmwareVersionRow | null> {
  const existing = await getFirmwareForOwner(userId, id)
  if (!existing) return null
  const now = new Date()
  const result = await updateById<FirmwareVersionRow>(FW_TABLE, existing.id, {
    status: 'published',
    released_at: now,
    updated_at: now,
  })
  return result.data ? firmwareRecord(result.data) : null
}

/** Returns all device IDs owned by the given user. */
async function ownerDeviceIds(userId: string): Promise<string[]> {
  const rows = await findMany<{ id: string }>(DEVICE_TABLE, {
    where: [{ field: 'owner_id', operator: '=', value: userId }],
    limit: 10_000,
  })
  return rows.map((r) => r.id)
}

/** Returns all device IDs belonging to a fleet that the given user owns. */
async function fleetDeviceIds(userId: string, fleetId: string): Promise<string[]> {
  const fleet = await findById<Record<string, unknown>>('fleets', fleetId)
  if (!fleet || fleet.owner_id !== userId) return []
  const memberships = await findMany<{ device_id: string }>('fleet_memberships', {
    where: [{ field: 'fleet_id', operator: '=', value: fleetId }],
    limit: 10_000,
  })
  return memberships.map((m) => m.device_id)
}

/**
 * Create a rollout, materialize per-device tasks + `firmware_update`
 * device commands, and best-effort broadcast realtime notifications.
 */
export async function createRolloutForOwner(
  userId: string,
  input: {
    firmware_id: string
    device_ids?: string[]
    fleet_id?: string | null
    strategy?: RolloutStrategy
  },
): Promise<
  | { ok: true; rollout: FirmwareRolloutRow; targets: string[] }
  | { ok: false; reason: 'not_found' | 'not_published' | 'no_targets' }
> {
  if (!isUuid(input.firmware_id)) return { ok: false, reason: 'not_found' }
  const firmwareId = input.firmware_id.toLowerCase()
  const fleetId =
    input.fleet_id && (isUuid(input.fleet_id) || !hasPool()) ? input.fleet_id.toLowerCase() : null
  const selected = await withFirmwareLock(FW_TABLE, firmwareId, userId, async () => {
    const firmware = await getFirmwareForOwner(userId, firmwareId)
    if (!firmware) return { ok: false, reason: 'not_found' } as const
    if (firmware.status !== 'published') return { ok: false, reason: 'not_published' } as const

    const owned = new Set(await ownerDeviceIds(userId))
    const fleet = fleetId ? await fleetDeviceIds(userId, fleetId) : []
    const candidates = [...(input.device_ids ?? []).map((id) => id.toLowerCase()), ...fleet]
    const targets = Array.from(new Set(candidates.filter((id) => owned.has(id))))
    if (targets.length === 0) return { ok: false, reason: 'no_targets' } as const

    const now = new Date()
    const created = await create<FirmwareRolloutRow>(ROLLOUT_TABLE, {
      owner_id: userId,
      firmware_id: firmwareId,
      fleet_id: fleetId,
      device_ids: JSON.stringify(targets),
      strategy: input.strategy ?? 'immediate',
      status: 'active',
      target_count: targets.length,
      completed_count: 0,
      failed_count: 0,
      progress_percent: 0,
      created_at: now,
      updated_at: now,
    })
    if (!created.data) throw new Error('Firmware rollout was not created')
    const rollout = rolloutRecord(created.data)
    const queued: Array<{ deviceId: string; command: unknown }> = []
    for (const deviceId of targets) {
      const task = await create(TASK_TABLE, {
        rollout_id: rollout.id,
        firmware_id: firmwareId,
        device_id: deviceId,
        status: 'pending',
        error_message: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      })
      if (!task.data) throw new Error('Firmware task was not created')
      const command = await create(COMMAND_TABLE, {
        device_id: deviceId,
        command_type: 'firmware_update',
        payload: JSON.stringify({
          firmware_id: firmwareId,
          version: firmware.version,
          download_url: firmware.download_url,
          checksum: firmware.checksum,
          rollout_id: rollout.id,
        }),
        priority: 'high',
        status: 'pending',
        result: null,
        error_message: null,
        acknowledged_at: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      })
      if (!command.data) throw new Error('Firmware command was not created')
      queued.push({ deviceId, command: command.data })
    }
    return { ok: true, firmware, rollout, targets, queued } as const
  })
  if (!selected.ok) return selected

  const realtime = await getOptionalRealtime()
  if (realtime) {
    for (const { deviceId, command } of selected.queued) {
      try {
        await realtime.broadcast(`firmware:${deviceId}`, 'rollout', {
          firmware: selected.firmware,
          rollout_id: selected.rollout.id,
        })
        await realtime.broadcast(`commands:${deviceId}`, 'command', { command })
      } catch (_error) {
        // Realtime is best-effort after the database transaction has committed.
      }
    }
  }
  return { ok: true, rollout: selected.rollout, targets: selected.targets }
}

/** Owner-scoped rollout list. */
export async function listRolloutsForOwner(
  userId: string,
  filters: {
    firmware_id?: string
    status?: string
    page?: number
    limit?: number
  } = {},
): Promise<FirmwareRolloutRow[]> {
  const where: Array<{ field: string; operator: '='; value: unknown }> = [
    { field: 'owner_id', operator: '=', value: userId },
  ]
  if (filters.firmware_id) {
    if (!isUuid(filters.firmware_id)) return []
    where.push({ field: 'firmware_id', operator: '=', value: filters.firmware_id.toLowerCase() })
  }
  if (filters.status) where.push({ field: 'status', operator: '=', value: filters.status })
  const limit = filters.limit ?? 50
  const page = filters.page ?? 1
  const rows = await findMany<FirmwareRolloutRow>(ROLLOUT_TABLE, {
    where,
    orderBy: [{ field: 'created_at', direction: 'desc' }],
    limit,
    offset: (page - 1) * limit,
  })
  return rows.map(rolloutRecord)
}

/**
 * Record a per-device task status report. Updates the rollout's
 * completed/failed counters + progress percent; on success bumps the
 * device's `firmware_version` to the new release.
 */
export async function recordRolloutDeviceStatus(opts: {
  rolloutId: string
  deviceId: string
  ownerId: string
  status: RolloutTaskStatus
  errorMessage?: string | null
}): Promise<{ ok: true } | { ok: false; reason: 'task_not_found' }> {
  const missing = { ok: false, reason: 'task_not_found' } as const
  if (!isUuid(opts.rolloutId) || !isUuid(opts.deviceId)) return missing
  const rolloutId = opts.rolloutId.toLowerCase()
  const deviceId = opts.deviceId.toLowerCase()
  return withFirmwareLock(ROLLOUT_TABLE, rolloutId, opts.ownerId, async () => {
    const rollout = await findById<FirmwareRolloutRow>(ROLLOUT_TABLE, rolloutId)
    if (!rollout || rollout.owner_id !== opts.ownerId) return missing
    const device = await findById<{ owner_id: string }>(DEVICE_TABLE, deviceId)
    if (device?.owner_id !== opts.ownerId) return missing

    const tasks = await findMany<FirmwareUpdateTaskRow>(TASK_TABLE, {
      where: [
        { field: 'rollout_id', operator: '=', value: rolloutId },
        { field: 'device_id', operator: '=', value: deviceId },
      ],
      limit: 1,
    })
    const task = tasks[0]
    if (!task) return missing

    const now = new Date()
    const finished = opts.status === 'completed' || opts.status === 'failed'
    await updateById(TASK_TABLE, task.id, {
      status: opts.status,
      error_message: opts.errorMessage ?? null,
      completed_at: finished ? (task.completed_at ?? now) : null,
      updated_at: now,
    })

    const filter = { field: 'rollout_id', operator: '=' as const, value: rolloutId }
    const [completed, failed] = await Promise.all([
      count(TASK_TABLE, [filter, { field: 'status', operator: '=', value: 'completed' }]),
      count(TASK_TABLE, [filter, { field: 'status', operator: '=', value: 'failed' }]),
    ])
    const target = Number(rollout.target_count)
    const done = completed + failed
    const status =
      rollout.status === 'canceled'
        ? 'canceled'
        : done >= target
          ? failed
            ? 'failed'
            : 'completed'
          : 'active'
    await updateById(ROLLOUT_TABLE, rolloutId, {
      completed_count: completed,
      failed_count: failed,
      progress_percent: target ? Math.min(100, Math.round((done * 100) / target)) : 100,
      status,
      updated_at: now,
    })

    if (opts.status === 'completed') {
      const firmware = await getFirmwareForOwner(opts.ownerId, task.firmware_id)
      if (firmware) {
        await updateMany(
          DEVICE_TABLE,
          [
            { field: 'id', operator: '=', value: deviceId },
            { field: 'owner_id', operator: '=', value: opts.ownerId },
          ],
          { firmware_version: firmware.version, updated_at: now },
        )
      }
    }
    return { ok: true }
  })
}
