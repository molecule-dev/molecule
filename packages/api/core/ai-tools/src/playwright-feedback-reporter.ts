/**
 * Native Playwright events for incremental background feedback.
 *
 * @module
 */
import { stripVTControlCharacters } from 'node:util'

import type { PlaywrightFeedbackFailure } from './playwright-feedback-types.js'
import {
  MAX_REPORTED_CHECK_OBSERVATIONS,
  parsePlaywrightCheckAnnotations,
  type PlaywrightCheckObservation,
} from './playwright-report.js'
import { redactSecrets } from './utilities.js'

/**
 * A standard Playwright reporter, placed beside each run's private outputs. It
 * records onTestEnd, so the first exact failure need not wait for the rest of
 * the spec file. No page injection, test rewrite, screenshots or trace overhead.
 * @returns A CommonJS reporter loadable by the project's installed Playwright.
 */
export function feedbackReporterSource(): string {
  return String.raw`
const fs = require('node:fs');
module.exports = class FeedbackReporter {
  began = performance.now();
  starts = new Map();
  onTestBegin(test) { this.starts.set(test.id, performance.now() - this.began); }
  onBegin(config, suite) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    this.began = performance.now();
    // The selected tests, and the tests of each outermost serial group (describe.serial or
    // describe.configure({mode:'serial'})): those depend on each other and only run together.
    const serial = [];
    const walk = (s) => { if (s._parallelMode === 'serial') { serial.push(s.allTests().map((t) => t.id)); return; } s.suites.forEach(walk); };
    walk(suite);
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({selected: suite.allTests().map((t) => t.id), serial}) + '\n');
  }
  onTestEnd(test, result) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    const timing = this.starts.has(test.id) ? {startedAfterMs: this.starts.get(test.id)} : {};
    const rawAnnotations = Array.isArray(result.annotations) && result.annotations.length > 0
      ? result.annotations
      : (Array.isArray(test.annotations) ? test.annotations : []);
    const checkAnnotations = [];
    for (const a of rawAnnotations) {
      if (!a || (a.type !== 'mol-check' && a.type !== 'check-observation') || typeof a.description !== 'string' || !a.description) continue;
      checkAnnotations.push({type: a.type, description: a.description.slice(0, 4000)});
      if (checkAnnotations.length >= 64) break;
    }
    const obsMeta = checkAnnotations.length > 0
      ? {resultStatus: result.status, expectedStatus: test.expectedStatus, checkAnnotations}
      : {};
    if (result.status !== 'skipped' && result.status === test.expectedStatus) {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, passed: true, ...timing, ...obsMeta}) + '\n');
      return;
    }
    if (result.status === 'skipped') {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, skipped: true, ...timing, ...obsMeta}) + '\n');
      return;
    }
    if (result.status === test.expectedStatus || !['failed','timedOut'].includes(result.status)) {
      if (checkAnnotations.length > 0) {
        fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, ...timing, ...obsMeta}) + '\n');
      }
      return;
    }
    const errors = result.errors || [];
    const error = errors.map(e => e.message || '').join('\n');
    const location = [...errors].reverse().find(e => e.location)?.location || test.location;
    const attachment = result.attachments.find(a => a.name === 'error-context' && a.path);
    let rendered;
    if (attachment) try {
      const text = fs.readFileSync(attachment.path, 'utf8');
      const fence = String.fromCharCode(96).repeat(3);
      const yaml = text.split(fence + 'yaml\n')[1];
      if (yaml) rendered = yaml.split(fence)[0].trim().slice(0, 2000);
      else {
        const section = text.split('# Page snapshot')[1];
        if (section) rendered = section.split(fence)[1]?.split('\n').slice(1).join('\n').trim().slice(0, 2000);
      }
    } catch {}
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS,
      JSON.stringify({id: test.id, ...timing, ...obsMeta, spec: location.file, line: location.line, error: error.slice(0, 6000), rendered}) + '\n');
  }
};`
}

/** What the reporter saw of one run, by test id (`TestCase.id`, the form `--last-failed` reads). */
export interface NativeTestOutcomes {
  /** Tests that ended failed, in the order they ended. */
  failed: string[]
  /** Tests that ended passed, in the order they ended. */
  passed: string[]
  /** Tests that ended skipped: self-skipped, or not run after a serial group's failure. */
  skipped: string[]
  /** Every test the run selected, once it started; undefined before that. */
  selected?: string[]
  /** Each outermost serial group the run selected: its tests run only together. */
  serial: string[][]
  /** Monotonic offsets from reporter onBegin, independent of the backend's wall clock. */
  tests: Array<{ id: string; status: 'passed' | 'failed' | 'skipped'; startedAfterMs: number }>
}

const testId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

/**
 * The ids of the tests the reporter saw end, by outcome, in the form Playwright's own last-run
 * record (`.last-run.json` `failedTests`) uses, so a run stopped before it finished still says
 * which tests failed and which passed, and which of its selected tests never ended.
 * @param text - Reporter JSONL; an incomplete final line waits for the next read.
 * @returns Distinct test ids per outcome, in the order the tests ended, and the run's selection.
 */
export function nativeTestOutcomes(text: string): NativeTestOutcomes {
  const failed = new Set<string>()
  const passed = new Set<string>()
  const skipped = new Set<string>()
  const tests: NativeTestOutcomes['tests'] = []
  let selected: string[] | undefined
  let serial: string[][] = []
  if (text.length > 1_000_000) return { failed: [], passed: [], skipped: [], serial: [], tests: [] }
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const event = JSON.parse(line) as {
        id?: unknown
        passed?: unknown
        skipped?: unknown
        error?: unknown
        selected?: unknown
        serial?: unknown
        startedAfterMs?: unknown
      }
      if (Array.isArray(event.selected)) {
        selected = event.selected.filter(testId).slice(0, 1000)
        serial = Array.isArray(event.serial)
          ? event.serial
              .filter((group): group is unknown[] => Array.isArray(group))
              .map((group) => group.filter(testId).slice(0, 1000))
              .filter((group) => group.length > 1)
          : []
        continue
      }
      if (!testId(event.id)) continue
      if (event.passed === true) passed.add(event.id)
      else if (event.skipped === true) skipped.add(event.id)
      else if (typeof event.error === 'string') failed.add(event.id)
      if (
        typeof event.startedAfterMs === 'number' &&
        Number.isFinite(event.startedAfterMs) &&
        event.startedAfterMs >= 0
      ) {
        const status =
          event.passed === true
            ? 'passed'
            : event.skipped === true
              ? 'skipped'
              : typeof event.error === 'string'
                ? 'failed'
                : undefined
        if (status) tests.push({ id: event.id, status, startedAfterMs: event.startedAfterMs })
      }
    } catch (_error) {
      /* not a completed native event */
    }
  }
  return {
    failed: [...failed],
    passed: [...passed],
    skipped: [...skipped],
    ...(selected ? { selected } : {}),
    serial,
    tests,
  }
}

/**
 * Read structured check observation annotations (`'mol-check'` or
 * `'check-observation'`) emitted by the native feedback reporter.
 *
 * Strictly derives `outcome` from the real Playwright `TestResult.status`
 * captured by `onTestEnd` (`'passed'` only when `resultStatus === 'passed'`
 * and `expectedStatus === 'passed'`; failed, timed-out, interrupted, and
 * skipped tests are never reported as `'passed'`). Retried tests keep the
 * observations from their latest completed attempt.
 *
 * @param text - Reporter JSONL; an incomplete final line waits for the next read.
 * @param options - Optional redactor applied to string `measured` and `assertion` fields (defaults to {@link redactSecrets}).
 * @returns Structured check observations in test completion order, bounded by {@link MAX_REPORTED_CHECK_OBSERVATIONS}.
 */
export function nativeCheckObservations(
  text: string,
  options?: { sanitize?: (text: string) => string },
): PlaywrightCheckObservation[] {
  if (text.length > 1_000_000) return []
  const sanitize = options?.sanitize ?? redactSecrets
  const byTest = new Map<string, PlaywrightCheckObservation[]>()
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const event = JSON.parse(line) as {
        id?: unknown
        passed?: unknown
        skipped?: unknown
        error?: unknown
        resultStatus?: unknown
        expectedStatus?: unknown
        checkAnnotations?: unknown
      }
      if (!testId(event.id)) continue
      const annotations = Array.isArray(event.checkAnnotations) ? event.checkAnnotations : []
      if (annotations.length === 0) {
        if (event.passed === true || event.skipped === true || typeof event.error === 'string') {
          byTest.delete(event.id)
        }
        continue
      }
      const resultStatus =
        typeof event.resultStatus === 'string'
          ? event.resultStatus
          : event.skipped === true
            ? 'skipped'
            : typeof event.error === 'string'
              ? 'failed'
              : null
      const expectedStatus = typeof event.expectedStatus === 'string' ? event.expectedStatus : null
      const parsed = parsePlaywrightCheckAnnotations(annotations, {
        testId: event.id,
        resultStatus,
        expectedStatus,
        sanitize,
      })
      byTest.set(event.id, parsed)
    } catch (_error) {
      /* not a completed native event */
    }
  }
  const out: PlaywrightCheckObservation[] = []
  for (const entries of byTest.values()) {
    for (const obs of entries) {
      if (out.length >= MAX_REPORTED_CHECK_OBSERVATIONS) return out
      out.push(obs)
    }
  }
  return out
}

/**
 * Read native failure events; incomplete final lines wait for the next read.
 * @param text - Reporter JSONL, not runner-log inference.
 * @param sourceFiles - Triggering source files from the scheduler.
 * @returns Every completed native test failure, redacted and bounded.
 */
export function nativeFeedbackFailures(
  text: string,
  sourceFiles: string[],
): PlaywrightFeedbackFailure[] {
  const out: PlaywrightFeedbackFailure[] = []
  if (text.length > 1_000_000) return out
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const event = JSON.parse(line) as {
        spec?: unknown
        id?: unknown
        line?: unknown
        error?: unknown
        rendered?: unknown
      }
      if (
        typeof event.spec !== 'string' ||
        typeof event.line !== 'number' ||
        typeof event.error !== 'string'
      )
        continue
      const error = redactSecrets(stripVTControlCharacters(event.error).slice(0, 6_000))
      const locator =
        /(?:Locator:\s*|waiting for )(locator\([^\n]+|getBy[^\n]+)/.exec(error)?.[1] ??
        /strict mode violation: ([^\n]+)/.exec(error)?.[1] ??
        /(?:^|\n)((?:Error: )?expect\([^\n]+|AssertionError:[^\n]+)/.exec(error)?.[1] ??
        // Navigation waits can expire before the overall test budget. They have no
        // locator, but still carry the native operation, test line and page snapshot.
        /(?:^|\n)TimeoutError: ((?:page|locator)\.[\w.]+): Timeout \d+ms exceeded\./.exec(
          error,
        )?.[1] ??
        // A UI loop can exhaust the test budget between actions. Playwright then names
        // page.waitForTimeout/locator.count rather than a locator. That is still the
        // supplied test's real failure, with its native location and page snapshot.
        (/Test timeout of \d+ms exceeded\./.test(error)
          ? /(?:^|\n)Error: ((?:page|locator)\.[\w.]+):/.exec(error)?.[1]
          : undefined)
      // A native failed-test event is evidence even when an exception has no locator.
      // Keep its own first error line rather than hiding it as runner unavailability.
      const operation = locator ?? error.split('\n').find((line) => line.trim())
      if (!operation) continue
      out.push({
        spec: event.spec,
        line: event.line,
        error,
        locator: operation,
        ...(testId(event.id) ? { testId: event.id } : {}),
        ...(typeof event.rendered === 'string' && event.rendered
          ? { rendered: redactSecrets(event.rendered.slice(0, 2000)) }
          : {}),
        sourceFiles,
      })
    } catch (_error) {
      /* not a completed native event */
    }
  }
  return out
}
