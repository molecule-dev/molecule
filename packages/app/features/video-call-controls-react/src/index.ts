/**
 * Video-call participant tile and controls bar.
 *
 * Exports:
 * - `<VideoCallControls>`: bottom controls bar (mute/video/screen-share/leave).
 * - `<ParticipantTile>`: single participant card with name, mute, hand-raised, speaking ring.
 *
 * Pure controlled UI: the app owns WebRTC/SDK plumbing (pair with
 * `@molecule/api-video-rooms` + `@molecule/api-video-rooms-livekit` server-side)
 * and passes state and callbacks down.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 *
 * import { ParticipantTile, VideoCallControls } from '@molecule/app-video-call-controls-react'
 *
 * function CallBar() {
 *   const [audioOn, setAudioOn] = useState(true)
 *   const [videoOn, setVideoOn] = useState(true)
 *   return (
 *     <div>
 *       <ParticipantTile name="Alice" audioEnabled={audioOn} speaking />
 *       <VideoCallControls
 *         audioEnabled={audioOn}
 *         onToggleAudio={() => setAudioOn((v) => !v)}
 *         videoEnabled={videoOn}
 *         onToggleVideo={() => setVideoOn((v) => !v)}
 *         onLeave={() => console.log('leave call')}
 *       />
 *     </div>
 *   )
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Controlled UI & slots:** `<VideoCallControls>` and `<ParticipantTile>` keep zero SDK state; pass `<video>` via `videoSlot`, omit `onToggleScreenShare` without `getDisplayMedia`, add actions via `extraControls`.
 * - **Track attach & detach lifecycle:** attach local and remote video via `track.attach(el)` and always call `track.detach(el)` in effect cleanup so track swaps and unmounts never leak media elements.
 * - **Remote-only audio playback:** keep `<video muted>` and render separate `<audio>` elements ONLY for remote participants (never attach or play local microphone audio) to prevent feedback.
 * - **Autoplay audio recovery:** watch `RoomEvent.AudioPlaybackStatusChanged` / `!room.canPlaybackAudio` and render a click-driven `room.startAudio()` control in `extraControls` when autoplay is blocked.
 * - **Room disconnect & listener cleanup:** on unmount or navigation while `room.connect()` is pending, call `room.removeAllListeners()` and `room.disconnect()` so camera and microphone tracks never leak.
 *
 * @module
 */

export * from './ParticipantTile.js'
export * from './VideoCallControls.js'
