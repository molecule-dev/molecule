/**
 * `Error.stack` parsing into PostHog stack frames.
 *
 * Understands the two formats browsers produce:
 *
 * - V8 (Chrome, Edge, Node): `    at fn (https://app/x.js:10:5)`, `    at https://app/x.js:10:5`,
 *   `    at async fn (...)`, eval frames `at eval (eval at fn (https://app/x.js:1:2), <anonymous>:1:1)`.
 * - Gecko / WebKit (Firefox, Safari): `fn@https://app/x.js:10:5`, `@https://app/x.js:10:5`,
 *   Firefox eval frames `fn@https://app/x.js line 5 > eval:1:2`.
 *
 * Lines in neither format (the V8 message line, blank lines) are skipped.
 *
 * @module
 */

import type { PostHogStackFrame } from './types.js'

/** PostHog's own browser SDK keeps at most 50 frames. */
export const MAX_FRAMES = 50

/** Longer lines are minified-bundle noise or attacker-sized input; skip them like PostHog does. */
const MAX_LINE_LENGTH = 1024

const V8_LINE = /^\s*at\s+/
/** `<location>:<line>:<column>` with both numbers optional. */
const LOCATION = /^(.*?)(?::(\d+))?(?::(\d+))?$/
const GECKO_LOCATION = /^(?:[a-z][a-z\d+.-]*:|\/|\[native code\])/i
const NOT_APP =
  /\/node_modules\/|^(?:native|\[native code\]|<anonymous>)$|^(?:chrome|moz|safari(?:-web)?)-extension:/

const toNumber = (text: string | undefined): number | undefined =>
  text === undefined ? undefined : Number(text)

/** Build a frame from a location like `https://app/x.js:10:5`. */
const frameFromLocation = (location: string, fn: string): PostHogStackFrame | null => {
  const match = LOCATION.exec(location.trim())
  const filename = match?.[1]
  if (!match || !filename) return null
  const frame: PostHogStackFrame = {
    platform: 'web:javascript',
    filename,
    function: fn && fn !== '<anonymous>' ? fn : '?',
    in_app: !NOT_APP.test(filename),
  }
  const lineno = toNumber(match[2])
  const colno = toNumber(match[3])
  if (lineno !== undefined) frame.lineno = lineno
  if (colno !== undefined) frame.colno = colno
  return frame
}

/** Parse one V8 frame line (already known to start with `at`). */
const parseV8Line = (line: string): PostHogStackFrame | null => {
  const body = line.replace(V8_LINE, '').replace(/^async\s+/, '')
  const open = body.indexOf(' (')
  if (open < 0 || !body.endsWith(')')) return frameFromLocation(body, '')
  const fn = body.slice(0, open)
  let location = body.slice(open + 2, -1)
  // `eval at fn (https://app/x.js:1:2), <anonymous>:1:1`: report the script that called eval.
  const evalOrigin = /^eval at [^(]*\((.*?)\)/.exec(location)
  if (evalOrigin?.[1]) location = evalOrigin[1]
  return frameFromLocation(location, fn)
}

/** Parse one Gecko/WebKit frame line (`fn@location`). */
const parseGeckoLine = (line: string): PostHogStackFrame | null => {
  const at = line.indexOf('@')
  if (at < 0) return null
  const fn = line.slice(0, at).trim()
  let location = line.slice(at + 1)
  // Firefox eval: `https://app/x.js line 5 > eval:1:2`: report the script that called eval.
  const evalOrigin = / line (\d+) > (?:eval|Function)/.exec(location)
  if (evalOrigin) location = `${location.slice(0, evalOrigin.index)}:${evalOrigin[1]}`
  // A message line such as `Error: mail ada@example.com` is not a frame: frames point at a URL or path.
  if (!GECKO_LOCATION.test(location)) return null
  return frameFromLocation(location, fn)
}

/**
 * Parses an `Error.stack` string into PostHog frames, ordered oldest call
 * first and the crashing frame last (PostHog's order, the reverse of the
 * stack text). Keeps at most the {@link MAX_FRAMES} innermost frames.
 *
 * @param stack - The `Error.stack` text.
 * @returns The parsed frames; empty when nothing could be parsed.
 */
export const parseStackFrames = (stack: string | undefined): PostHogStackFrame[] => {
  if (!stack) return []
  const lines = stack.split('\n').filter((line) => line.length <= MAX_LINE_LENGTH)
  const v8 = lines.some((line) => V8_LINE.test(line))
  const frames: PostHogStackFrame[] = []
  for (const line of lines) {
    if (frames.length >= MAX_FRAMES) break
    if (v8 && !V8_LINE.test(line)) continue
    const frame = v8 ? parseV8Line(line) : parseGeckoLine(line)
    if (frame) frames.push(frame)
  }
  return frames.reverse()
}
