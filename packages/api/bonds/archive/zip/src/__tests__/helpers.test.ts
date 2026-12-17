/**
 * Tests for the CRC-32, timestamp and name-decoding helpers.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { ArchiveError } from '@molecule/api-archive'

import { crc32, crc32Portable } from '../crc32.js'
import { decodeCp437, decodeEntryName } from '../names.js'
import {
  DOS_NO_TIMESTAMP,
  extendedTimestampField,
  fromDosDateTime,
  readDosTimestamp,
  readExtendedTimestamp,
  toDosDateTime,
} from '../time.js'

/** 'cafe.txt' with an e acute, built from a code point so the source stays ASCII. */
const CAFE_TXT = `caf${String.fromCodePoint(0xe9)}.txt`

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

describe('crc32', () => {
  it.each([
    ['', 0x00000000],
    ['a', 0xe8b7be43],
    ['123456789', 0xcbf43926],
    ['The quick brown fox jumps over the lazy dog', 0x414fa339],
  ])('checksums %j as the IEEE CRC-32 check value', (text, expected) => {
    expect(crc32(bytes(text))).toBe(expected)
    expect(crc32Portable(bytes(text))).toBe(expected)
  })

  it('agrees with the native implementation on random data', () => {
    for (const length of [1, 7, 256, 4096, 100_003]) {
      const data = randomBytes(length)
      expect(crc32Portable(data)).toBe(crc32(data))
    }
  })

  it('checksums a view into a larger buffer by its own bytes', () => {
    const whole = bytes('xx123456789yy')
    expect(crc32Portable(whole.subarray(2, 11))).toBe(0xcbf43926)
    expect(crc32(whole.subarray(2, 11))).toBe(0xcbf43926)
  })
})

describe('MS-DOS date/time', () => {
  it('round-trips a local date at 2-second resolution', () => {
    const date = new Date(2024, 4, 6, 7, 8, 10)
    const dos = toDosDateTime(date)
    expect(fromDosDateTime(dos.date, dos.time)).toEqual(date)
  })

  it('rounds odd seconds down', () => {
    const dos = toDosDateTime(new Date(2024, 0, 1, 0, 0, 59))
    expect(fromDosDateTime(dos.date, dos.time)).toEqual(new Date(2024, 0, 1, 0, 0, 58))
  })

  it('clamps dates before 1980 and after 2107', () => {
    const early = toDosDateTime(new Date(1970, 0, 1))
    expect(fromDosDateTime(early.date, early.time)).toEqual(new Date(1980, 0, 1, 0, 0, 0))
    const late = toDosDateTime(new Date(2200, 5, 1))
    expect(fromDosDateTime(late.date, late.time)).toEqual(new Date(2107, 11, 31, 23, 59, 58))
  })

  it('writes 1980-01-01 00:00:00 for no timestamp, and reads that pair back as none', () => {
    expect(DOS_NO_TIMESTAMP).toEqual({ date: 0x0021, time: 0 })
    expect(fromDosDateTime(DOS_NO_TIMESTAMP.date, DOS_NO_TIMESTAMP.time)).toEqual(
      new Date(1980, 0, 1),
    )
    expect(readDosTimestamp(DOS_NO_TIMESTAMP.date, DOS_NO_TIMESTAMP.time)).toBeUndefined()
    expect(readDosTimestamp(0x0021, 2)).toEqual(new Date(1980, 0, 1, 0, 0, 4))
    expect(readDosTimestamp(0, 0)).toBeUndefined()
    const dos = toDosDateTime(new Date(2024, 4, 6, 7, 8, 10))
    expect(readDosTimestamp(dos.date, dos.time)).toEqual(new Date(2024, 4, 6, 7, 8, 10))
  })

  it.each([
    ['all-zero fields', 0, 0],
    ['month 13', (44 << 9) | (13 << 5) | 1, 0],
    ['day 0', (44 << 9) | (1 << 5) | 0, 0],
    ['31 February', (44 << 9) | (2 << 5) | 31, 0],
    ['hour 24', (44 << 9) | (1 << 5) | 1, 24 << 11],
    ['minute 60', (44 << 9) | (1 << 5) | 1, 60 << 5],
    ['second 60', (44 << 9) | (1 << 5) | 1, 30],
  ])('reads %s as no date', (_label, date, time) => {
    expect(fromDosDateTime(date, time)).toBeUndefined()
  })
})

describe('extended timestamp extra field', () => {
  it('writes tag 0x5455, size 5, the mtime flag and UTC seconds', () => {
    const field = extendedTimestampField(new Date(Date.UTC(2022, 2, 4, 5, 6, 8, 900)))
    expect(field?.readUInt16LE(0)).toBe(0x5455)
    expect(field?.readUInt16LE(2)).toBe(5)
    expect(field?.readUInt8(4)).toBe(1)
    expect(field?.readInt32LE(5)).toBe(Date.UTC(2022, 2, 4, 5, 6, 8) / 1000)
  })

  it('round-trips through the reader', () => {
    const date = new Date(Date.UTC(1999, 11, 31, 23, 59, 59))
    const field = extendedTimestampField(date)
    expect(field).toBeDefined()
    expect(readExtendedTimestamp((field as Buffer).subarray(4))).toEqual(date)
  })

  it('supports dates before 1970 within the signed 32-bit range', () => {
    const date = new Date(Date.UTC(1950, 0, 1))
    const field = extendedTimestampField(date) as Buffer
    expect(readExtendedTimestamp(field.subarray(4))).toEqual(date)
  })

  it('is omitted outside the signed 32-bit seconds range', () => {
    expect(extendedTimestampField(new Date(Date.UTC(2040, 0, 1)))).toBeUndefined()
    expect(extendedTimestampField(new Date(Date.UTC(1800, 0, 1)))).toBeUndefined()
  })

  it('reads nothing from a field without the mtime flag or too short', () => {
    expect(readExtendedTimestamp(new Uint8Array([0x02, 1, 2, 3, 4]))).toBeUndefined()
    expect(readExtendedTimestamp(new Uint8Array([0x01, 1, 2]))).toBeUndefined()
  })
})

describe('entry names', () => {
  it('reads ASCII and UTF-8 names with or without the UTF-8 flag', () => {
    expect(decodeEntryName(bytes('plain/name.txt'), 0)).toBe('plain/name.txt')
    expect(decodeEntryName(bytes(CAFE_TXT), 0x0800)).toBe(CAFE_TXT)
    expect(decodeEntryName(bytes(CAFE_TXT), 0)).toBe(CAFE_TXT)
  })

  it('keeps a leading byte-order mark instead of dropping it', () => {
    const name = decodeEntryName(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), 0x0800)
    expect(name.codePointAt(0)).toBe(0xfeff)
    expect(name.length).toBe(2)
  })

  it('reads a non-UTF-8 name without the flag as code page 437', () => {
    // 0x82 = e acute, 0x94 = o diaeresis, 0xE1 = sharp s in CP437.
    const name = decodeEntryName(new Uint8Array([0x63, 0x61, 0x66, 0x82, 0x94, 0xe1]), 0)
    expect(name).toBe(`caf${String.fromCodePoint(0xe9, 0xf6, 0xdf)}`)
  })

  it('maps every CP437 high byte to one character', () => {
    const all = new Uint8Array(128).map((_value, index) => 0x80 + index)
    const decoded = [...decodeCp437(all)]
    expect(decoded).toHaveLength(128)
    expect(decoded[0].codePointAt(0)).toBe(0xc7)
    expect(decoded[127].codePointAt(0)).toBe(0xa0)
  })

  it('refuses a name flagged UTF-8 that is not UTF-8', () => {
    let caught: unknown
    try {
      decodeEntryName(new Uint8Array([0x61, 0xff, 0x62]), 0x0800)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ArchiveError)
    expect((caught as ArchiveError).code).toBe('corrupt')
  })
})
