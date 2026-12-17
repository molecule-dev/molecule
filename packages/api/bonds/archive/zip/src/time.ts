/**
 * Entry timestamps: the MS-DOS date/time pair every ZIP header carries (local wall-clock time,
 * 2-second resolution, 1980–2107) and the Info-ZIP extended timestamp extra field (`0x5455`,
 * UTC seconds), which this bond writes beside it and prefers when reading.
 *
 * @module
 */

/** Header ID of the Info-ZIP extended timestamp extra field. */
export const EXTENDED_TIMESTAMP_TAG = 0x5455

/** Earliest year an MS-DOS date can hold. */
const DOS_MIN_YEAR = 1980
/** Latest year an MS-DOS date can hold. */
const DOS_MAX_YEAR = 2107
/** Smallest and largest signed 32-bit second counts the extended timestamp can hold. */
const INT32_MIN = -0x80000000
const INT32_MAX = 0x7fffffff

/**
 * An MS-DOS date/time pair, as stored in ZIP headers.
 */
export interface DosDateTime {
  /** Bits 15–9 year − 1980, 8–5 month, 4–0 day. */
  date: number
  /** Bits 15–11 hours, 10–5 minutes, 4–0 seconds ÷ 2. */
  time: number
}

/**
 * The MS-DOS pair for 1980-01-01 00:00:00, the earliest it can hold. Written for an entry that
 * has no timestamp (a valid date, unlike all-zero fields, which tools list as `80-000-00` and
 * extract with a garbage modification time), and read back as none.
 */
export const DOS_NO_TIMESTAMP: Readonly<DosDateTime> = Object.freeze({
  date: (1 << 5) | 1,
  time: 0,
})

/**
 * Converts a date to the MS-DOS pair (local time), clamped to 1980-01-01 00:00:00 …
 * 2107-12-31 23:59:58, with odd seconds rounded down.
 *
 * @param date - A valid date.
 * @returns The MS-DOS date/time pair.
 */
export const toDosDateTime = (date: Date): DosDateTime => {
  const year = date.getFullYear()
  if (year < DOS_MIN_YEAR) return { ...DOS_NO_TIMESTAMP }
  if (year > DOS_MAX_YEAR) {
    return {
      date: ((DOS_MAX_YEAR - DOS_MIN_YEAR) << 9) | (12 << 5) | 31,
      time: (23 << 11) | (59 << 5) | 29,
    }
  }
  return {
    date: ((year - DOS_MIN_YEAR) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
  }
}

/**
 * Converts an MS-DOS pair (local time) to a date.
 *
 * @param date - The MS-DOS date field.
 * @param time - The MS-DOS time field.
 * @returns The date, or `undefined` when the pair is not a real date and time (all-zero
 *   fields, which this bond writes when an entry has no timestamp, or 31 February).
 */
export const fromDosDateTime = (date: number, time: number): Date | undefined => {
  const year = DOS_MIN_YEAR + (date >>> 9)
  const month = (date >>> 5) & 0x0f
  const day = date & 0x1f
  const hours = time >>> 11
  const minutes = (time >>> 5) & 0x3f
  const seconds = (time & 0x1f) * 2
  if (month < 1 || month > 12 || day < 1 || hours > 23 || minutes > 59 || seconds > 59) {
    return undefined
  }
  const result = new Date(year, month - 1, day, hours, minutes, seconds)
  return result.getDate() === day ? result : undefined
}

/**
 * An entry's MS-DOS timestamp as this bond reports it: none for {@link DOS_NO_TIMESTAMP} (what
 * this bond and reproducible-build tools write for "no time") or an invalid pair, else the date.
 *
 * @param date - The MS-DOS date field.
 * @param time - The MS-DOS time field.
 * @returns The date, or `undefined`.
 */
export const readDosTimestamp = (date: number, time: number): Date | undefined =>
  date === DOS_NO_TIMESTAMP.date && time === DOS_NO_TIMESTAMP.time
    ? undefined
    : fromDosDateTime(date, time)

/**
 * The extended timestamp extra field holding a modification time, or `undefined` when the time
 * falls outside the field's signed 32-bit seconds (before 1901 or after 2038).
 *
 * @param date - A valid date.
 * @returns The 9-byte extra field, or `undefined`.
 */
export const extendedTimestampField = (date: Date): Buffer | undefined => {
  const seconds = Math.floor(date.getTime() / 1000)
  if (seconds < INT32_MIN || seconds > INT32_MAX) return undefined
  const field = Buffer.alloc(9)
  field.writeUInt16LE(EXTENDED_TIMESTAMP_TAG, 0)
  field.writeUInt16LE(5, 2)
  field.writeUInt8(0x01, 4)
  field.writeInt32LE(seconds, 5)
  return field
}

/**
 * Reads the modification time from an extended timestamp field's data.
 *
 * @param data - The field's data (after its tag and size).
 * @returns The modification time, or `undefined` when the field does not carry one.
 */
export const readExtendedTimestamp = (data: Uint8Array): Date | undefined => {
  if (data.length < 5 || (data[0] & 0x01) === 0) return undefined
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return new Date(view.getInt32(1, true) * 1000)
}
