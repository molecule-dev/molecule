/**
 * Timed WebVTT captions.
 *
 * @module
 */

/** A WebVTT cue with a time interval in seconds. */
export interface WebVttCue {
  /** Inclusive start time. */
  start: number
  /** Exclusive end time. */
  end: number
  /** The cue text. */
  text: string
}

const TIMESTAMP = '(?:(\\d{2,}):)?([0-5]\\d):([0-5]\\d)\\.(\\d{3})'
const TIMING = new RegExp(`^${TIMESTAMP}[ \\t]+-->[ \\t]+${TIMESTAMP}(?:[ \\t].*)?$`)

/**
 * Reads timed text from a WebVTT file in playback order.
 * @param file - WebVTT file contents.
 * @returns Valid cues sorted by start time.
 */
export function parseWebVtt(file: string): WebVttCue[] {
  const [header, ...blocks] = file
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '')
    .split(/\n{2,}/)
  if (!/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(header)) return []

  const cues: WebVttCue[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    if (/^NOTE(?:[ \t]|$)/.test(lines[0])) continue
    const timingLine = lines[0].includes('-->') ? 0 : 1
    const timing = TIMING.exec(lines[timingLine] ?? '')
    if (!timing) continue
    const start =
      (Number(timing[1] ?? 0) * 60 + Number(timing[2])) * 60 +
      Number(timing[3]) +
      Number(timing[4]) / 1000
    const end =
      (Number(timing[5] ?? 0) * 60 + Number(timing[6])) * 60 +
      Number(timing[7]) +
      Number(timing[8]) / 1000
    if (Number.isFinite(end) && start < end) {
      cues.push({ start, end, text: lines.slice(timingLine + 1).join('\n') })
    }
  }
  return cues.sort((a, b) => a.start - b.start || b.end - a.end)
}

/**
 * Reads the joined text of the cues active at a playback position.
 * @param cues - Parsed WebVTT cues.
 * @param time - Playback position in seconds.
 * @returns Active cue text, or an empty string between cues.
 */
export function activeWebVttText(cues: readonly WebVttCue[], time: number): string {
  return cues
    .filter(({ start, end }) => start <= time && time < end)
    .map(({ text }) => text)
    .join('\n')
}

/**
 * Loads a WebVTT track, with optional cancellation when its source changes.
 * @param url - Caption track URL.
 * @param signal - Cancellation for the request.
 * @returns Parsed cues.
 */
export async function loadWebVtt(url: string, signal?: AbortSignal): Promise<WebVttCue[]> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`Caption request failed with status ${response.status}.`)
  return parseWebVtt(await response.text())
}
