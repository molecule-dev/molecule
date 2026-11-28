/**
 * Streaming transport for Expo SDK 53 and later. React Native's global fetch
 * buffers the body. Expo fetch exposes its native receive-data events as a
 * readable byte stream and Expo's runtime initializes the UTF-8 TextDecoder.
 * @module
 */

import { fetch } from 'expo/fetch.js'

import type { StreamingFetch } from './streaming.js'

export * from './streaming.js'

/** Fetch a streaming response using Expo's device networking implementation. */
export const fetchStream: StreamingFetch = (url, init) => fetch(url, init)
