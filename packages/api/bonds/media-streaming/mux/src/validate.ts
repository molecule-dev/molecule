/**
 * Input validation for the Mux provider.
 *
 * Caller-supplied IDs are interpolated into REST paths and playback URLs, and
 * caller-supplied media inputs decide whether bytes are uploaded, a file is
 * read, or Mux is told to fetch a URL. These helpers fail closed.
 *
 * @module
 */

import { isAbsolute } from 'node:path'

import type { TranscodeProfile } from '@molecule/api-media-streaming'

/** Mux asset, upload and playback IDs are ASCII alphanumeric. */
const MUX_ID = /^[A-Za-z0-9]{1,255}$/

/** A URL scheme prefix (`scheme:`), including scheme-only forms without `//`. */
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i

/** Characters that would break an M3U8 line or quoted attribute. */
const PLAYLIST_UNSAFE = /["\r\n]/

/** Where a validated media input comes from. */
export type MediaSource =
  { kind: 'bytes'; bytes: Buffer } | { kind: 'url'; url: string } | { kind: 'file'; path: string }

/**
 * Asserts that a caller-supplied value is a Mux ID (ASCII alphanumeric).
 *
 * Rejecting everything else keeps `../`, `?`, `#` and `/` out of the REST
 * path (`/assets/{id}`) and playback URLs built from the value.
 *
 * @param value - The caller-supplied ID.
 * @param label - Field name used in the error message (e.g. `'asset id'`).
 * @returns The validated ID, unchanged.
 * @throws {Error} When the value is not an alphanumeric Mux ID.
 */
export const assertMuxId = (value: string, label: string): string => {
  if (typeof value !== 'string' || !MUX_ID.test(value)) {
    throw new Error(
      `Invalid ${label}: Mux IDs are 1-255 ASCII letters and digits (got ${JSON.stringify(value)})`,
    )
  }
  return value
}

/**
 * Asserts that a caller-supplied segment index is a non-negative integer.
 *
 * @param index - The caller-supplied segment index.
 * @returns The validated index, unchanged.
 * @throws {Error} When the value is not a non-negative integer.
 */
export const assertSegmentIndex = (index: number): number => {
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
    throw new Error(
      `Invalid segment index: must be a non-negative integer (got ${JSON.stringify(index)})`,
    )
  }
  return index
}

/**
 * Asserts that a value is an absolute `http:` or `https:` URL that Mux can
 * download from.
 *
 * @param value - The caller-supplied URL.
 * @returns The URL as given.
 * @throws {Error} When the value is not an absolute http(s) URL.
 */
export const assertHttpUrl = (value: string): string => {
  let parsed: URL | undefined
  try {
    parsed = new URL(value)
  } catch (_error) {
    // Intentional: an unparsable string is reported below with the value itself.
    parsed = undefined
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new Error(
      `Invalid media URL: Mux ingests absolute http(s) URLs only (got ${JSON.stringify(value)})`,
    )
  }
  return value
}

/**
 * Classifies a `createStream()` / `transcode()` input.
 *
 * - a non-empty `Buffer` is uploaded through a Mux direct upload;
 * - an `http(s)://` URL is ingested by Mux itself (Mux's servers fetch it,
 *   not yours, so it must be publicly reachable);
 * - a local absolute path is read from disk and uploaded.
 *
 * Other schemes (`file:`, `mux:`, `data:` …), relative paths and empty
 * inputs are rejected.
 *
 * @param input - The caller-supplied media input.
 * @returns Where the media comes from.
 * @throws {Error} When the input is empty or not one of the accepted forms.
 */
export const classifyMediaInput = (input: Buffer | string): MediaSource => {
  if (Buffer.isBuffer(input)) {
    if (input.length === 0) throw new Error('Invalid media input: the Buffer is empty')
    return { kind: 'bytes', bytes: input }
  }
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error(
      'Invalid media input: expected a Buffer, a public http(s) URL or an absolute path',
    )
  }
  if (/^https?:\/\//i.test(input)) return { kind: 'url', url: assertHttpUrl(input) }
  if (URL_SCHEME_PREFIX.test(input) || input.includes('://') || !isAbsolute(input)) {
    throw new Error(
      `Invalid media input: strings must be a public http(s) URL or a local absolute file path (got ${JSON.stringify(input)})`,
    )
  }
  return { kind: 'file', path: input }
}

/**
 * Asserts that a transcode profile list is usable: at least one profile, each
 * with a playlist-safe name, positive integer dimensions and positive bitrates.
 *
 * @param profiles - The caller-supplied profiles.
 * @returns The validated profiles, unchanged.
 * @throws {Error} When the list is empty or a profile is malformed.
 */
export const assertTranscodeProfiles = (profiles: TranscodeProfile[]): TranscodeProfile[] => {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new Error('Invalid transcode profiles: pass at least one profile')
  }
  for (const profile of profiles) {
    const label = JSON.stringify(profile?.name)
    if (
      typeof profile?.name !== 'string' ||
      !profile.name.trim() ||
      PLAYLIST_UNSAFE.test(profile.name)
    ) {
      throw new Error(
        `Invalid transcode profile name ${label}: must be non-empty without quotes or line breaks`,
      )
    }
    for (const key of ['width', 'height'] as const) {
      if (!Number.isInteger(profile[key]) || profile[key] <= 0) {
        throw new Error(`Invalid transcode profile ${label}: ${key} must be a positive integer`)
      }
    }
    for (const key of ['videoBitrate', 'audioBitrate'] as const) {
      if (!Number.isFinite(profile[key]) || profile[key] <= 0) {
        throw new Error(`Invalid transcode profile ${label}: ${key} must be a positive number`)
      }
    }
  }
  return profiles
}

/**
 * Asserts that a string can be written into an M3U8 playlist line or quoted
 * attribute without injecting extra lines or attributes.
 *
 * @param value - The value to write (a segment URI, variant URI or profile name).
 * @param label - Field name used in the error message.
 * @returns The validated value, unchanged.
 * @throws {Error} When the value contains a double quote or a line break.
 */
export const assertPlaylistSafe = (value: string, label: string): string => {
  if (typeof value !== 'string' || PLAYLIST_UNSAFE.test(value)) {
    throw new Error(
      `Invalid ${label}: must not contain quotes or line breaks (got ${JSON.stringify(value)})`,
    )
  }
  return value
}
