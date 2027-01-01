/**
 * Video rooms core interface for molecule.dev.
 *
 * Defines the standard interface for real-time video room providers
 * (Daily.co, LiveKit, Twilio Video, Agora, etc.). Used by apps such as
 * virtual classrooms, telemedicine, video conferencing, and screen
 * sharing.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Durable membership authorization:** persist call and membership rows (`video_calls`, `video_call_participants`) in your DB and authorize every join or close against membership before minting tokens.
 * - **Lazy private room & owner-token discard:** ensure provider room at join via `getRoom()` -> `createRoom({ name, privacy: 'private', maxParticipants })` (LiveKit rejects `'public'`); discard `createRoom().token`.
 * - **Stable identity & duplicate handling:** issue short-lived per-user tokens via `createMeetingToken()` with `userName: userId` (never display names) to prevent `DUPLICATE_IDENTITY` collisions.
 * - **Host-only privileges:** set `isOwner: true` strictly for verified call hosts in `createMeetingToken()`; non-host participants must always receive `isOwner: false`.
 * - **Ended-before-close ordering:** mark the durable call record ended BEFORE calling idempotent `deleteRoom(name)` so concurrent joiners cannot recreate or join a closing room.
 * - **Server-only keys & recordings:** keep provider API keys server-side (return only `{ url, token }`), copy expiring `Recording.downloadUrl` to app storage, and use `@molecule/api-video-meetings` for calendar calls.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip). Live WebRTC media cannot
 * run inside the sandbox, so verify room lifecycle and minted token contracts server-side:
 * - [ ] `createRoom` persists a durable call record and room `name`; `getRoom(name)` reflects
 *   configured `privacy`/`maxParticipants`, and `deleteRoom(name)` causes `getRoom` to return `null`.
 * - [ ] Each participant receives a distinct short-lived token scoped to `room.name` carrying
 *   unique `userName` (`userId`) and host-only `isOwner`.
 * - [ ] Provider API keys stay server-side; unauthorized callers cannot mint join tokens.
 *
 * @module
 * @example
 * ```typescript
 * import {
 *   setProvider,
 *   createRoom,
 *   createMeetingToken,
 *   listRecordings,
 * } from '@molecule/api-video-rooms'
 * import { createProvider } from '@molecule/api-video-rooms-daily-co'
 *
 * // Bond a provider at startup (reads DAILY_CO_API_KEY when config is omitted)
 * setProvider(createProvider())
 *
 * // Lazily ensure a private room and discard any owner token returned by createRoom()
 * const room = await createRoom({
 *   name: 'class-101',
 *   privacy: 'private',
 *   maxParticipants: 30,
 *   recording: true,
 * })
 *
 * // Issue a short-lived per-user token using stable userId as userName
 * const token = await createMeetingToken(room.name, {
 *   userName: 'user-ada',
 *   isOwner: false,
 *   expiresAt: new Date(Date.now() + 15 * 60_000),
 * })
 *
 * const recordings = await listRecordings(room.name)
 * console.log(room.url, Boolean(token), recordings.length)
 * ```
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
export * from './video-rooms.js'
