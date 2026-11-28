/**
 * Angular mic-permission + MediaRecorder UI primitive — emits a `Blob` once the
 * user finishes recording. Pure browser API; no upload, no transcription.
 *
 * Exports `<AudioRecorder>` — the Angular counterpart of
 * `@molecule/app-audio-recorder-react`: the same props (React names) and the
 * same DOM for the same input. Wire to any backend by handling `onRecorded`.
 *
 * @example
 * ```ts
 * import { Component } from '@angular/core'
 * import { AudioRecorder } from '@molecule/app-audio-recorder-angular'
 *
 * @Component({
 *   selector: 'app-voice-note',
 *   standalone: true,
 *   imports: [AudioRecorder],
 *   template: `
 *     <div
 *       mol-audio-recorder
 *       [maxDurationSeconds]="300"
 *       [onRecorded]="onRecorded"
 *     ></div>
 *   `,
 * })
 * export class VoiceNote {
 *   readonly onRecorded = (rec: {
 *     blob: Blob
 *     mimeType: string
 *     durationSeconds: number
 *   }): void => {
 *     console.log(`Captured ${rec.durationSeconds}s of ${rec.mimeType}`)
 *     void uploadVoiceNote(rec.blob)
 *   }
 * }
 * ```
 *
 * @remarks
 * `getUserMedia` only exists in a secure context — the recorder works on
 * `https://` and `localhost`, and permanently shows the error state on
 * plain HTTP. The requested `mimeType` is best-effort: unsupported types
 * silently fall back to the browser default (the actual type is reported
 * in `onRecorded`). Use `recording.file.arrayBuffer()` to read the bytes or
 * `recording.file.appendTo(form, field)` to upload them with multipart form data.
 * Reaching `maxDurationSeconds` auto-stops and still
 * fires `onRecorded`. The recording dot's pulse uses a `mol-pulse` CSS
 * animation shipped in the molecule base stylesheet
 * (`@molecule/app-ui-tailwind`'s `base.css`, loaded by every molecule app),
 * so the dot animates out of the box; a host that does not load that
 * stylesheet can define `@keyframes mol-pulse { 50% { opacity: .4 } }`
 * itself (without it the dot is static but recording still works).
 * Translations come from the companion
 * `@molecule/app-locales-audio-recorder` locale bond.
 *
 * @module
 */

export * from './audio-recorder.component.js'
export * from './types.js'
