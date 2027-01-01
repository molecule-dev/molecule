/**
 * Tool factory — builds AITool[] from schemas + ExecutionBackend.
 *
 * Each tool's execute() delegates to the backend for I/O,
 * with shared validation, path resolution, and output formatting.
 *
 * @module
 */

import { posix } from 'path'

import type { AITool } from '@molecule/api-ai'

import { browserProbeOverBudgetAdvice, browserProbeRefusal } from './browser-probe.js'
import { commandPlan, commandStepView, logicalCommandText } from './command-plan.js'
import { endsInBackground } from './command-position.js'
import {
  commandCutRun,
  CUT_AT_BUDGET,
  cutRunSentence,
  suiteRunExitCode,
  suiteSummary,
} from './cut-run.js'
import {
  addChangeSpan,
  type CharSpan,
  computeContentRevision,
  countLines,
  diffChangeSpans,
  type EditReplacementFailure,
  type EditReplacementFailureReason,
  expandDeclarationSpans,
  findFormattedMatchNeighborhood,
  findImportBlockNeighborhood,
  type LineRange,
  renderEditExcerpt,
  renderLineWindow,
  renderOccurrenceSnippets,
  renderSmallFile,
} from './edit-excerpt.js'
export {
  computeContentRevision,
  type EditReplacementFailure,
  type EditReplacementFailureReason,
  type LineRange,
} from './edit-excerpt.js'
import {
  INLINE_SCRIPT_BUDGET_MS,
  inlineLocalScriptCommand,
  inlineScriptRunawaySentence,
} from './inline-script.js'
import {
  guardToolExecute,
  hasEditReplacementField,
  missingParamError,
  normalizeEditReplacement,
  normalizeExpectedRevision,
  ToolInputError,
} from './input-normalizer.js'
import { diffLineCount } from './line-diff.js'
import { createMultiFileTools } from './multi-file-tools.js'
import { pipelineExitCodeNote } from './pipeline-exit-note.js'
import {
  commandWritesReportTo,
  PLAYWRIGHT_REPORT_SUFFIX,
  playwrightReportPathFor,
  type PlaywrightRunReport,
  summarizePlaywrightReport,
} from './playwright-report.js'
import { retainPlaywrightArtifacts } from './report-attachment-retention.js'
import { requestScopedCommand } from './request-test-exclusions.js'
import { TOOL_SCHEMAS } from './schemas.js'
import {
  foregroundBrowserProbe,
  foregroundServerCommand,
  SERVER_OVER_BUDGET_ADVICE,
  serverCommandRefusal,
  startsServerProgram,
} from './server-command.js'
import { leadingSleepPeek } from './sleep-peek.js'

/** Threshold after which a slow non-test background command advises handing progress back instead of polling in a loop. */
const NON_TEST_LONG_RUN_MS = 5 * 60_000

/** Matches commands that invoke a test runner / suite (Playwright, Vitest, Jest, etc.). */
const TEST_SUITE_COMMAND_RE =
  /\b(?:playwright|vitest|jest|mocha|cypress|ava|tap|pytest|phpunit|rspec|go\s+test|cargo\s+test|npm\s+(?:run\s+)?test(?::[a-z0-9_-]+)?|yarn\s+test|pnpm\s+test|run-tests)\b/i

/** Matches test-runner output signals in a background log (for wrapper-launched test suites). */
const TEST_RUNNER_LOG_RE = /[✘✗]|^[ \t]*Running \d+ tests?\b/m

/**
 * Return true when a background command is not a test runner invocation.
 *
 * @param command - The background command text.
 * @returns True when the command is non-empty and does not invoke a known test runner.
 */
function isNonTestBackgroundCommand(command?: string): boolean {
  return (
    typeof command === 'string' && command.trim().length > 0 && !TEST_SUITE_COMMAND_RE.test(command)
  )
}

/** Hosts can retain their script-write fallback when an older package lacks this hook. */
export const supportsBackgroundScriptPreparation = true

/**
 * The shell a background command's script runs in: bash, the shell a foreground command runs in
 * (a sandbox backend's `bash -c`), so moving a command to the background never changes what its
 * text means. A host that checks a script before launch (`prepareBackgroundScript`) asks this
 * same shell, e.g. `${BACKGROUND_SCRIPT_SHELL} -n <path>`, so its answer is the launch's.
 */
export const BACKGROUND_SCRIPT_SHELL = 'bash'

/**
 * Total waiting, per background task, after which a growing task receives
 * an elapsed-time progress update. This never refuses an explicit wait.
 */
const stuckAfterMs = (): number => Number(process.env.MOL_AI_BG_STUCK_AFTER_MS) || 5 * 60 * 1000
/** Cumulative wait_for_task time per task id, this process. */
const waitedByTask = new Map<string, number>()
/**
 * Each waited task's log size at the end of its last wait. A command whose log
 * keeps growing is slow, not stuck: a serial 139-test suite was called stuck at
 * 560 s and the executor was told to kill it while its log still grew.
 */
const logBytesByTask = new Map<string, number>()

/** The file a background command writes its own output to, when it redirects it. */
const outputFileByTask = new Map<string, string>()

/**
 * The standard Playwright machine report each background task was launched with, when the launch
 * could carry one ({@link streamingBackgroundCommand}'s `reportPath`).
 *
 * The path is derived from the task id (`playwright-report.ts`), so a process that restarted
 * mid-run still finds it — nothing here is the only record of where the file is.
 */
const reportByTask = new Map<string, string>()

/**
 * One report file's bounded facts and retained native attachments, or honest omissions.
 *
 * A report that is not there is NOT "the run failed nothing": `summarizePlaywrightReport` answers
 * `missing`, and every reader treats that as no machine data rather than as a clean run.
 *
 * @param backend - The project's execution backend.
 * @param path - The report file's absolute path (`/tmp/…`).
 * @param sanitize - The consumer's redactor for the error text the record carries.
 * @returns The bounded record with per-call attachment copies; never a verdict.
 */
export async function readPlaywrightRunReport(
  backend: Pick<ExecutionBackend, 'readFile' | 'run'>,
  path: string,
  sanitize: (text: string) => string,
): Promise<PlaywrightRunReport> {
  let text: string
  try {
    text = await backend.readFile(path)
  } catch (error) {
    // No file under this path: the run left no report (killed before it ended, or it was launched
    // before this sideband existed). Absence is said, never read as a clean run.
    return {
      status: 'missing',
      path,
      reason:
        'the run left no report at this path' +
        (error instanceof Error && error.message ? ` (${error.message})` : ''),
      stats: null,
      failures: [],
      omittedFailures: 0,
    }
  }
  return retainPlaywrightArtifacts(backend, summarizePlaywrightReport(text, { path, sanitize }))
}

/**
 * Recovered legacy task ids whose command ENDS with a backgrounded statement (`… &`).
 *
 * Such a launch returns the status of the backgrounding operation itself — a launch
 * acknowledgement — and its wrapper is expected to be gone while the run it started still walks, so
 * neither the wrapper's code nor its death says the run ended ({@link taskEndState}). The run's own
 * output is the only ending that counts. New tasks append a shell `wait` and record the actual
 * child's status; only scripts recovered from earlier versions need this compatibility path.
 */
const detachedByTask = new Set<string>()

/**
 * Task ids whose log has SHOWN a failure's own body under a `✘` row — the inline failure switch's
 * effect, read from the log itself ({@link logShowsInlineFailureBodies}).
 *
 * The wait note may promise that each failure's own error sits under its ✘ line only when the
 * log actually carries one: a run printing its failures only in the end-of-run summary would send
 * the model grepping a file they were not in (a recurring class). The command's shape cannot
 * answer that question — every background launch is
 * given the switch, and the executor's own wrapper passes it on — so the evidence is the log, read
 * during the wait: nothing else notices a wrapper-launched run's cause, which otherwise reaches
 * the model minutes late.
 */
const inlineFailuresByTask = new Set<string>()

/**
 * How each background task was started: the command as it was actually run (after
 * {@link streamingBackgroundCommand} rewrote it) and the directory it ran in.
 *
 * A mid-run note has to hand over the re-run of a test that just failed, and a re-run is composed
 * from the command that is still walking ({@link rerunOfRunningSuite}) — a whole-suite re-run is
 * what the executor must not be handed for now, and a re-run narrowed for the wrong directory
 * resolves the failing test's `file:line` against the wrong suite.
 */
const runByTask = new Map<
  string,
  { command: string; cwd?: string; diagnosticCauses?: Set<string> }
>()
/** Last observed logical step, so step changes also reset diagnostics between wait calls. */
const diagnosticStepByTask = new Map<string, string>()

/**
 * The background task ids each backend launched. Every map above is keyed by task id alone and is
 * shared by every project this process serves, so a task is only ever read as THIS project's when
 * this backend started it or its files are in this project's sandbox ({@link ownedTaskIds}).
 * Without that, a sleep in one project was held for a walk running in another's sandbox, and its
 * note carried that project's command.
 */
const launchedByBackend = new WeakMap<ExecutionBackend, Set<string>>()

/** A task id this tool minted — the only shape a /tmp path is ever built from. */
const TASK_ID = /^mol-bg-[a-z0-9]+-[a-z0-9]+$/

/**
 * Which of `ids` are this project's tasks: launched through this backend, or with the files a
 * launch writes (`/tmp/<id>.sh`, `.log`, `.pid`) present in this backend's sandbox — the second
 * answer survives an API restart, which empties process memory but not the sandbox.
 *
 * @param backend - The project's execution backend.
 * @param ids - Candidate task ids.
 * @returns The owned subset, or null when none is known to be owned and the sandbox could not answer.
 */
async function ownedTaskIds(backend: ExecutionBackend, ids: string[]): Promise<Set<string> | null> {
  const launched = launchedByBackend.get(backend)
  const owned = new Set(ids.filter((id) => launched?.has(id)))
  const rest = [...new Set(ids)].filter((id) => !owned.has(id) && TASK_ID.test(id))
  if (!rest.length) return owned
  let stdout: string
  try {
    const r = await backend.run(
      `for i in ${rest.join(' ')}; do ` +
        `{ [ -e /tmp/$i.sh ] || [ -e /tmp/$i.log ] || [ -e /tmp/$i.pid ]; } && echo "MOL_OWN_TASK $i"; ` +
        `done; echo MOL_OWN_TASKS_END`,
      { timeout: 5_000 },
    )
    stdout = String(r.stdout ?? '')
  } catch (_error) {
    // The sandbox did not answer: only what this backend launched is known to be its own.
    return owned.size ? owned : null
  }
  if (!stdout.includes('MOL_OWN_TASKS_END')) return owned.size ? owned : null
  for (const m of stdout.matchAll(/^MOL_OWN_TASK (\S+)$/gm))
    if (rest.includes(m[1]!)) owned.add(m[1]!)
  return owned
}

/**
 * Why a finished suite run's result carries no exit code: the code a pipeline reports is its last
 * stage's, and a stage after the runner (or a code of 0 beside a failure in the tally) is not the
 * run's verdict. Said in the result so the missing field does not read as an omission.
 */
const FILTERED_EXIT_NOTE =
  'No exit code is reported for this run: a stage after the test runner produced the pipeline’s ' +
  'code (or the code says 0 beside a failure in the tally), so read the pass/fail tally in the ' +
  'log instead.'

/**
 * What a finished run says when its suite sits inside a `sh -c '<command>'` string: the stages are
 * positions in THAT string, so the platform cannot point at one in the command's own text. Said
 * instead of {@link FILTERED_EXIT_NOTE} — that note names a stage after the runner, and this run
 * cannot be read as having one; a command with nothing piped after the runner keeps its code.
 */
const UNPLACED_KEPT_NOTE =
  'The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own ' +
  'text; nothing follows the runner there, so the exit code above is the run’s own — read the ' +
  'pass/fail tally in the log for the verdict.'

/** {@link UNPLACED_KEPT_NOTE} when between them a stage after the runner produced the code. */
const UNPLACED_PIPED_NOTE =
  'The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own ' +
  'text, and a stage after the runner may have produced the pipeline’s code: none is reported, ' +
  'so read the pass/fail tally in the log instead.'

/**
 * The sentence a finished suite run's result carries about its exit code, or null when the code it
 * reports is the run's own and needs no explanation.
 *
 * {@link FILTERED_EXIT_NOTE} names a stage after the runner, so it is said only when the parse
 * found one; a run whose stages cannot be placed says THAT instead, and keeps the command's own
 * code when nothing follows the runner.
 *
 * @param placement - Where the code came from ({@link suiteRunPipelinePlacement}).
 * @param reported - The code the result reports, or null when it reports none.
 * @returns The note, or null.
 */
function suiteExitCodeNote(
  placement: SuiteRunPipelinePlacement,
  reported: number | null,
): string | null {
  if (placement.unplaced) return reported === null ? UNPLACED_PIPED_NOTE : UNPLACED_KEPT_NOTE
  return reported === null ? FILTERED_EXIT_NOTE : null
}

/**
 * Task ids whose own-output file has already been looked for this process.
 * {@link outputFileByTask} is empty for every task after a restart — it is
 * process memory and the task is not — so without this the recovery below
 * would re-read the task's script on every single wait.
 */
const outputFileProbed = new Set<string>()

/**
 * How often a wait looks at a running task's log for a cause repeating among its failures.
 * Env-tunable so a test can exercise it.
 */
const repeatingCauseLookMs = (): number => Number(process.env.MOL_AI_BG_CAUSE_LOOK_MS) || 10_000

/**
 * Task ids a wait has already named a repeating cause for. The note is news once; a second wait
 * on the same run has nothing to add to it, and re-sending it would spend the executor's turns
 * telling it what it has already been told.
 *
 * Only a wait that ENDED EARLY on the finding lands here ({@link earlyReturnCause}); a lead does
 * not, because the wait it was found in keeps looking — a run can go from a shared duration to a
 * proven cause failing everything as the app goes down, and that is exactly the finding the wait
 * must not sleep through.
 */
const repeatingCauseNoted = new Set<string>()

/**
 * Task ids whose mid-run finding has already ridden a result as a note ({@link
 * repeatingFailureNote} without an {@link earlyReturnCause}). Same rule as
 * {@link repeatingCauseNoted} — news once, and the executor still has the ✘ rows in its context —
 * but kept apart from it, because a task in this set keeps being looked at.
 */
const midRunLeadNoted = new Set<string>()

/**
 * The shell command that stops a background task by pid: the pid the platform wrote when it
 * detached the run, plus every process under it.
 *
 * Both halves matter and neither is a pattern. Killing only the pid file's entry can leave the
 * runner (`sh -c` wraps the command here) orphaned and still driving the app, and a
 * `pkill -f <something>` is the shape that matches the shell running the kill itself — the
 * platform holds that command once with the processes it would hit named
 * (`molecule-dev/api/src/ai/pattern-kill-guard.ts`). `pgrep -P` walks to a real pid list, which
 * is what the guard's own note sends the executor to.
 *
 * @param taskId - The task's `mol-bg-…` handle (format already checked by the caller).
 * @returns The pids, space-separated, or '' when the pid file is gone.
 */
const taskPidsCommand = (taskId: string): string =>
  `R=$(cat /tmp/${taskId}.pid 2>/dev/null); ` +
  'all() { echo "$1"; for c in $(pgrep -P "$1" 2>/dev/null); do all "$c"; done; }; ' +
  'all "$R" | tr "\\n" " "'

/**
 * Where a background task's stop script lives, beside its `.sh`, `.log`, `.pid` and `.exit`.
 *
 * @param taskId - The task's `mol-bg-…` handle.
 * @returns The script's path.
 */
export const taskStopFile = (taskId: string): string => `/tmp/${taskId}.stop`

/**
 * The script that stops a background task and every process under it, as they are when it RUNS.
 *
 * A pid list taken when a note is written goes stale: a test runner replaces a worker after a
 * failure, and the new worker is in no list. Killing only the pid file's shell leaves the runner
 * orphaned, still holding the sandbox's one Playwright slot, so the next walk is refused.
 * So the walk happens here, at stop time: the kernel's own child lists
 * (`/proc/<pid>/task/<tid>/children`) or `pgrep -P` where those are absent. Every process gets
 * TERM, any still running a second later gets KILL, and a task that recorded no exit code is
 * given 143 (the TERM status), so `wait_for_task` reports it stopped at once instead of waiting
 * for a process test to notice.
 *
 * The executor runs it as `sh <file>`: a file name, so no kill pattern of its own matches the
 * shell running it (`molecule-dev/api/src/ai/pattern-kill-guard.ts`).
 *
 * @param taskId - The task's `mol-bg-…` handle.
 * @returns The script's text.
 */
export function taskStopScript(taskId: string): string {
  return [
    `# Stops background task ${taskId} and every process it started.`,
    `R=$(cat /tmp/${taskId}.pid 2>/dev/null)`,
    'all() {',
    '  echo "$1"',
    '  k=$(cat /proc/"$1"/task/*/children 2>/dev/null) || k=$(pgrep -P "$1" 2>/dev/null)',
    '  for c in $k; do all "$c"; done',
    '}',
    'if [ -n "$R" ]; then',
    '  P=$(all "$R")',
    '  kill $P 2>/dev/null',
    '  sleep 1',
    '  kill -9 $P 2>/dev/null',
    'fi',
    `[ -s /tmp/${taskId}.exit ] || echo 143 > /tmp/${taskId}.exit`,
    'exit 0',
    '',
  ].join('\n')
}

/**
 * The command that stops a running background task, read from the sandbox's own files.
 *
 * THE one builder for it, so every note that hands the executor a way to stop a run hands over the
 * same pid-only form: a `pkill -f <something>` matches the shell running it (its argv IS the
 * command), and `molecule-dev/api/src/ai/pattern-kill-guard.ts` holds exactly that — a stuck note
 * that suggested `kill $(cat /tmp/<id>.pid) 2>/dev/null; pkill -f <id>.sh` was refused by the
 * platform's own guard, and the same shape costs a refused call every time. The pid tree is the
 * whole of what the pattern was for: the detached shell and every process under it.
 *
 * @param backend - The execution backend.
 * @param taskId - The task's `mol-bg-…` handle.
 * @returns `sh /tmp/<id>.stop` for a task this tool launched with its stop script
 *   ({@link taskStopScript}); for an older task, `kill <pids>` from a walk made now, falling back
 *   to the task's own pid file when the walk comes back empty (a sandbox without `pgrep`, or a pid
 *   file already gone, in which case the pid-file form is still the one the platform's guard names).
 */
export async function taskStopCommand(backend: ExecutionBackend, taskId: string): Promise<string> {
  const fallback = `kill $(cat /tmp/${taskId}.pid)`
  const stopFile = taskStopFile(taskId)
  try {
    const r = await backend.run(
      `[ -s ${stopFile} ] && echo MOL_STOP_SCRIPT || { ${taskPidsCommand(taskId)}; }`,
      { timeout: 10_000 },
    )
    if (String(r.stdout ?? '').trim() === 'MOL_STOP_SCRIPT') return `sh ${stopFile}`
    const pids = String(r.stdout ?? '')
      .split(/\s+/)
      .filter((p) => /^\d+$/.test(p))
    return pids.length ? `kill ${pids.join(' ')}` : fallback
  } catch (_error) {
    // The sandbox would not answer the pid walk. The pid-file form below is what the platform
    // tells the executor to use anyway, so there is nothing to report and nothing to lose.
    return fallback
  }
}

/**
 * How often a wait re-asks whether a task whose exit file has not appeared has ended. The exit
 * file is read every tick; this probe is a process test plus the task's own output, and 3 s is
 * close enough that a run which ended is never waited out (281 s were once spent on a walk that
 * ended in 20).
 */
const TASK_END_LOOK_MS = 3_000

/** How often a wait checks sandbox root disk space for low-disk warning / auto-halt. */
const TASK_DISK_LOOK_MS = 20_000

/** Warn the executor in `wait_for_task` when root disk usage reaches this percent. */
const TASK_DISK_WARN_PERCENT = 85

/** Warn the executor in `wait_for_task` when root disk free space drops to or below this MB. */
const TASK_DISK_WARN_FREE_MB = 2048

/** Automatically halt a running background task when root disk usage reaches this percent. */
const TASK_DISK_HALT_PERCENT = 92

/** Automatically halt a running background task when root disk free space drops to or below this MB. */
const TASK_DISK_HALT_FREE_MB = 512

/** Root filesystem headroom reported by `df -Pk /`. */
interface TaskRootDiskFacts {
  totalMB: number
  usedMB: number
  freeMB: number
  usedPercent: number
}

/**
 * Best-effort probe of sandbox root disk headroom (`df -Pk /`). Returns `null` when unavailable.
 */
async function readTaskRootDisk(backend: ExecutionBackend): Promise<TaskRootDiskFacts | null> {
  try {
    const r = await backend.run(`df -Pk / 2>/dev/null | awk 'NR==2{print $2, $3, $4}'`, {
      timeout: 5_000,
    })
    const parts = String(r?.stdout ?? '')
      .trim()
      .split(/\s+/)
    if (parts.length < 3 || !parts.slice(0, 3).every((p) => /^\d+$/.test(p))) return null
    const totalKb = Number(parts[0])
    const usedKb = Number(parts[1])
    const freeKb = Number(parts[2])
    if (!Number.isFinite(totalKb) || totalKb <= 0) return null
    const effectiveTotalKb = usedKb + freeKb
    const usedPercent =
      effectiveTotalKb > 0
        ? Math.min(100, Math.max(0, Math.round((usedKb / effectiveTotalKb) * 100)))
        : 100
    return {
      totalMB: Math.round(totalKb / 1024),
      usedMB: Math.round(usedKb / 1024),
      freeMB: Math.round(freeKb / 1024),
      usedPercent,
    }
  } catch (_error) {
    return null
  }
}

/** Whether a root disk reading crossed the auto-halt threshold before hitting ENOSPC. */
function isTaskDiskCritical(disk: TaskRootDiskFacts): boolean {
  return disk.usedPercent >= TASK_DISK_HALT_PERCENT || disk.freeMB <= TASK_DISK_HALT_FREE_MB
}

/** Format a low-disk warning suffix for a running task, or empty string when headroom is healthy. */
function taskDiskWarningSuffix(disk: TaskRootDiskFacts | null): string {
  if (!disk) return ''
  if (disk.usedPercent >= TASK_DISK_WARN_PERCENT || disk.freeMB <= TASK_DISK_WARN_FREE_MB) {
    return (
      ` Warning: sandbox root disk is ${disk.usedPercent}% full ` +
      `(${disk.freeMB} MB free of ${disk.totalMB} MB). This task will be stopped automatically ` +
      `if disk usage reaches ${TASK_DISK_HALT_PERCENT}%.`
    )
  }
  return ''
}

/** A normal task poll; shorter state probes cannot establish log growth during their wait. */
const TASK_POLL_MS = 2_000

/** How much of a task's own output the end test reads — a runner's tally is its last lines. */
const TASK_OUTPUT_END_BYTES = 4_000

/** What a background task's process and its own output say about whether it has ended. */
interface TaskEndState {
  /** Whether the task has ended. */
  ended: boolean
  /** The code its own output records (`EXIT=<n>`), or null when nothing recorded one. */
  exitCode: number | null
}

/**
 * The verdict an exit file holds, or null when it holds none.
 *
 * The launcher writes the file as `echo $? > <exitFile>`, which opens it and then writes the code
 * — so a reader can catch it EMPTY in between, and a wrapper killed at that instant leaves it
 * empty for good. Neither is a verdict. Reading it as 0 (what this used to do) hands back success
 * for a command that may have failed — the same fabrication `molecule-dev/api/src/ai/
 * background-tasks.ts` refuses when it treats such a read as "no exit file yet".
 *
 * @param raw - The exit file's content as read.
 * @returns The exit code it records, or null when it records none.
 */
function exitCodeIn(raw: string): number | null {
  const trimmed = raw.trim()
  return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : null
}

/**
 * The shell probe behind {@link taskEndState}: the code the launcher wrote, the pid it wrote, and
 * the end of the file the command redirects its own output to.
 *
 * The pid test is the one `molecule-dev/api/src/ai/background-tasks.ts` applies in `liveness` —
 * a written exit code ends the task, a live pid keeps it running, and a handle the sandbox cannot
 * account for stays unknown — so this package and that one cannot disagree about whether a task
 * is still walking.
 *
 * The exit file is read in THIS shell, beside the pid test, because the two are ONE observation.
 * Read as two round trips — a wait's tick reading the file, then this probe asking the pid — a
 * wrapper that finished and wrote its code between them was reported "ended without writing an
 * exit code" while its code was on disk (13/13 Hurl files green, `exitCode: null`, after a wait
 * that returned on the tick the run ended).
 *
 * The pid test runs BEFORE the exit file is read, and that order is the point: the launcher writes
 * the code and then exits, and `kill -0` answers "gone" only once the process is reaped — so a
 * "gone" answer means the write has already happened, and the read that follows cannot miss it.
 * Read first, the same shell would still have a window between the two statements.
 *
 * The first TWO lines are always the two headers, in this order, and the exit header is always
 * there (`unknown` when the file holds no code yet). {@link taskEndState} reads those positions
 * and nothing else, so a run whose own output prints `MOL_TASK_EXIT 0` cannot have that line
 * mistaken for a written code — the bytes a command can produce start at the third line.
 *
 * @param taskId - The task's `mol-bg-…` handle (format already checked by the caller).
 * @param own - The file the command redirects its own output to, when the launch could tell.
 * @returns The command; line 1 is `MOL_TASK_STATE <alive|gone|unknown>`, line 2
 *   `MOL_TASK_EXIT <n|unknown>`, and the rest the tail of the run's own output.
 */
const taskStateCommand = (taskId: string, own?: string): string =>
  `P=$(cat /tmp/${taskId}.pid 2>/dev/null); ` +
  `if [ -z "$P" ] || [ ! -f /tmp/${taskId}.sh ]; then S=unknown; ` +
  `elif kill -0 "$P" 2>/dev/null; then S=alive; ` +
  `else S=gone; fi; ` +
  `c=$(cat /tmp/${taskId}.exit 2>/dev/null); ` +
  `case "$c" in ''|*[!0-9]*) X=unknown;; *) X=$c;; esac; ` +
  `echo MOL_TASK_STATE "$S"; ` +
  `echo MOL_TASK_EXIT "$X"; ` +
  (own ? `tail -c ${TASK_OUTPUT_END_BYTES} ${shellQuote(own)} 2>/dev/null` : 'true')

/**
 * The ending a task's own output already records, read from the file its command redirects to.
 *
 * A command can put its real work in a subshell and leave the platform's wrapper waiting on
 * something else — `( runner > /tmp/full-run.log; echo EXIT=$? >> /tmp/full-run.log ) &` — so
 * the task log stays empty and the exit file may never appear while the run itself is over. The
 * run's own file is where its outcome is: an `EXIT=<n>` line the command appended, or the
 * runner's closing tally (Playwright's status lines, Vitest's `Tests …` line, Hurl's
 * `Executed files:`), which is the last thing a finished run prints.
 *
 * @param text - The tail of the task's own output file.
 * @returns Whether the output records an ending, and the code when it recorded one.
 */
function outputEnding(text: string): TaskEndState {
  const trimmed = text.trimEnd()
  if (!trimmed) return { ended: false, exitCode: null }
  // An explicit marker the command appended is the run's own verdict, whatever precedes it.
  const marker = /(?:^|\n)EXIT=(\d+)\s*$/.exec(trimmed)
  if (marker) return { ended: true, exitCode: Number(marker[1]) }
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trim()
  // A tally is an ending only as the LAST line: a second walk starts by printing its own header,
  // so a file whose last line is still the first walk's tally is between the two.
  const tallyLine =
    /^\d+\s+(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)\b/.test(lastLine) ||
    /^Tests\s+.+\(\d+\)$/.test(lastLine) ||
    /\bExecuted files:\s*\d+/.test(lastLine)
  if (!tallyLine) return { ended: false, exitCode: null }
  return { ended: suiteSummary(trimmed)?.finished ?? false, exitCode: null }
}

/**
 * Whether a background task has ENDED, asked of the task itself rather than of a note about it.
 *
 * A missing exit file alone is not "running": the launcher writes that file from the wrapper it
 * started, and a command that backgrounds its real work leaves the file missing after the run is
 * over. A wait can spend its whole remaining ceiling (281 s in one case) on a walk that had ended
 * in 20 s, and a `sleep 240; tail` on the same handle is answered "is live". The
 * end is read the way `molecule-dev/api/src/ai/background-tasks.ts` reads it — exit file, then
 * the pid — plus the one signal this package has and that tracker does not: the task's own output
 * file already holding its ending.
 *
 * @param backend - The execution backend the task runs on.
 * @param taskId - The task's `mol-bg-…` handle.
 * @returns Whether it has ended, and the code the exit file (or the run's own output) recorded,
 *   or null when there is no verdict to report.
 */
async function taskEndState(backend: ExecutionBackend, taskId: string): Promise<TaskEndState> {
  const own = outputFileByTask.get(taskId)
  const detached = detachedByTask.has(taskId)
  let stdout: string
  try {
    const r = await backend.run(taskStateCommand(taskId, own), { timeout: 5_000 })
    stdout = String(r.stdout ?? '')
  } catch (_error) {
    // A sandbox that cannot answer is not evidence of an ending: the quiet failure (a wait) beats
    // the loud one (a result handed back for a run that is still walking).
    return { ended: false, exitCode: null }
  }
  // The headers are OURS, at fixed positions — a line the run's own output prints that is shaped
  // like one cannot be read as one, and the bytes after line 2 are the run's tail regardless.
  const lines = stdout.split('\n').map((line) => line.replace(/\r$/, ''))
  const state = /^MOL_TASK_STATE (alive|gone|unknown)$/.exec(lines[0] ?? '')?.[1] ?? 'unknown'
  const headerCode = /^MOL_TASK_EXIT (\d+)$/.exec(lines[1] ?? '')?.[1]
  const reported = headerCode === undefined ? null : Number(headerCode)
  const ownEnding = outputEnding(lines.slice(2).join('\n'))
  // The run's own output can end the task while its wrapper is still alive: the wrapper may be
  // waiting on the wrong thing (m182's was blocked) while the run it started is over. An explicit
  // `EXIT=<n>` is that verdict — more specific than the wrapper's own code, which in that shape is
  // the status of the backgrounding statement, not of the run — and a bare tally is trusted only
  // once the pid is gone, because the instant between a walk's tally and its next walk's header
  // reads the same.
  if (ownEnding.ended && (ownEnding.exitCode !== null || state === 'gone')) return ownEnding
  // The code the launcher wrote, read in the same shell as the pid test. It is an ending only once
  // the wrapper is GONE: a wrapper still alive has not reached that write yet (or is a moment away
  // from exiting), so the code is not an ending for it — and a launch whose LAST statement is
  // backgrounded (`… &`) returned the status of the backgrounding operation, a launch
  // acknowledgement, that is never the run's verdict (see {@link detachedByTask}). Read after the
  // pid test, it is found here rather than reported as never written (xr-molecule-flash-m303).
  if (!detached && reported !== null && state === 'gone') return { ended: true, exitCode: reported }
  // A pid this sandbox can account for and that is gone, with no exit file: the wrapper that
  // writes the exit code was killed or exited, so the task ended and has no verdict to invent.
  if (!detached && state === 'gone') return { ended: true, exitCode: null }
  return { ended: false, exitCode: null }
}

/** A millisecond span the way a model reads it: seconds under 90, else minutes. */
function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const mins = Math.floor(s / 60)
  return s < 90 ? `${s} s` : s % 60 ? `${mins} min ${s % 60} s` : `${mins} min`
}

/**
 * When a background command started, read from its own id: the handle is minted
 * as `mol-bg-${Date.now().toString(36)}-…`, so the start stamp is in the id and
 * no new state has to be kept to have it.
 *
 * @param taskId - The handle a run_in_background command returned.
 * @returns Epoch ms, or null when the id carries no usable stamp (a hand-written
 * or synthetic id) — a wrong number in a note is worse than none.
 */
function taskStartedAt(taskId: string): number | null {
  const stamp = Number.parseInt(taskId.split('-')[2] ?? '', 36)
  const now = Date.now()
  return Number.isFinite(stamp) && stamp > now - 24 * 3600_000 && stamp < now + 60_000
    ? stamp
    : null
}

/**
 * The progress a run reports in its own log: the last `[done/total]` counter a
 * Playwright reporter writes (`[86/139] [chromium] › e2e/settings.spec.ts:…`).
 *
 * @param log - The log slice this wait read.
 * @returns The counter, or null when the log carries none.
 */
function logProgress(log: string): { done: number; total: number } | null {
  const last = [...log.matchAll(/\[(\d+)\/(\d+)\]/g)].at(-1)
  const done = Number(last?.[1])
  const total = Number(last?.[2])
  return last && total > 0 && done >= 0 && done <= total ? { done, total } : null
}

/**
 * Playwright's start-of-walk line, `Running 138 tests using 1 worker` — the first thing a walk
 * prints, so a second one in one log is a second walk.
 */
const WALK_START = /^[ \t]*Running \d+ tests?\b/gm

/**
 * One status line of a runner's closing tally — `  4 failed`, `  70 passed (4.5m)`,
 * `  65 skipped`.
 */
const TALLY_STATUS =
  /^[ \t]*(\d+)[ \t]+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b[^\n]*/gm

/**
 * A runner's CLOSING tally, the line that only prints once a walk has finished: Playwright's
 * duration-bearing `70 passed (4.5m)`, a `1 flaky` summary, or Hurl's `Executed files:` count.
 *
 * The same reading as molecule-dev's `suite-proof.ts` `FINAL_TALLY_RE` (the platform's finished-run
 * detector); this package cannot import it, so the shape is mirrored here and nowhere else.
 */
const FINISHED_TALLY =
  /\b\d+[ \t]+(?:passed|failed)[ \t]+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)|^[ \t]*\d+[ \t]+flaky\b|^[ \t]*Executed files:/m

/**
 * Whether a task's log holds a SECOND walk of the same suite — a finished tally followed by a
 * fresh `Running N tests` header — and what the finished walk's tally said.
 *
 * A command that chained two suite runs starts the second walk the moment the first ends, and the
 * wait used to read that log as one slow run ("slow, not stuck") for the whole second walk — 4.5
 * minutes of a duplicate walk that measured nothing, while the first walk had already printed
 * `4 failed / 65 skipped / 70 passed (4.5m)`.
 *
 * @param slice - The log slice this wait read.
 * @returns The finished walk's tally lines, or null when the log shows one walk (or none).
 */
function secondSuiteWalk(slice: string): { tally: string } | null {
  const header = [...slice.matchAll(WALK_START)].at(-1)
  if (!header || header.index === undefined) return null
  const finished = FINISHED_TALLY.exec(slice)
  // One walk prints its header FIRST and its tally last, so a tally before the last header is
  // another walk's. The slice repeats what it greps and then the log's own tail, so the same
  // tally can appear twice; one line per status, taken at its last position, keeps it once.
  if (!finished || finished.index === undefined || finished.index > header.index) return null
  const seen = new Map<string, { at: number; text: string }>()
  for (const match of slice.matchAll(TALLY_STATUS)) {
    if (match.index === undefined || match.index >= header.index) continue
    seen.set(match[2] ?? '', { at: match.index, text: match[0].trim().replace(/\s+/g, ' ') })
  }
  const tally = [...seen.values()]
    .sort((a, b) => a.at - b.at)
    .map((v) => v.text)
    .join(' / ')
  return { tally: tally || 'its closing tally' }
}

/**
 * What a wait knows about the command BESIDES "it has not exited": how long it
 * has been running, whether its output is still growing, how far its own log
 * says it has got, and how much longer that implies — one fact per clause, built
 * here so the note carrying them cannot state one of them twice.
 *
 * Three 290 s waits on one 8.3-minute suite can each answer only "Still running
 * after 280s": the run cannot tell a suite with 30 s left from one with 6 minutes
 * left, so the wait cadence — not the suite — sets the pace, and fourteen minutes
 * of waiting learn nothing. The elapsed time comes from the task id, the progress
 * from the log this wait already read, and the time left is the rate so far, said
 * as such.
 *
 * One such answer read "Still running after 342s of waiting, and its output is
 * still growing (71839 bytes) — slow, not stuck." and then this sentence, which
 * opens with the same growth clause and gives the same elapsed time in its other
 * format — one answer, two facts, each said twice. The clauses ARE the facts, and
 * {@link runningNote} is the
 * only place they become a sentence, so a lead the caller writes itself cannot
 * repeat one (the way `deployOwedNote` returns one sentence rather than a join).
 *
 * @param o - The wait's facts: `taskId`, the `slice` of the log it read,
 *   `stillWriting` (the log grew during this wait), `bytes` (the log's size, null
 *   when unreadable), `ceilingMs` (this call's ceiling, for "one more wait"), and
 *   `waitedMs` (the elapsed floor when the id carries no start stamp), and
 *   `observationMs` (this call's own polling interval, excluding earlier waits).
 *   Growth clauses require at least one normal poll: a near-zero state probe
 *   observes the log's contents, not whether it grew during the preceding wait.
 *   Task age, progress counters and rate estimates remain valid for those probes.
 * @returns The clauses in reading order. The first states the elapsed time, so a
 *   sentence built from them always says something.
 */
function waitProgressClauses(o: {
  taskId: string
  slice: string
  stillWriting: boolean
  bytes: number | null
  ceilingMs: number
  waitedMs: number
  observationMs: number
}): string[] {
  const startedAt = taskStartedAt(o.taskId)
  const sinceStart = startedAt === null ? null : Math.max(0, Date.now() - startedAt)
  // A task id this process minted always carries its start stamp; a synthetic one
  // does not, and the time this call spent waiting is then the floor for how long
  // the command has been running — it ran throughout that wait.
  const clauses = [
    sinceStart === null
      ? `it has been running at least ${durationText(o.waitedMs)}`
      : `it has been running ${durationText(sinceStart)}`,
  ]
  // A log that already finished one walk and started another says so instead of "slow, not
  // stuck": the growth is the SECOND walk printing, and its counter is not this run's progress.
  const secondWalk = secondSuiteWalk(o.slice)
  if (o.observationMs >= TASK_POLL_MS && !secondWalk) {
    if (o.stillWriting)
      clauses.push(`its output is still growing (${o.bytes} bytes) — slow, not stuck`)
    else if (o.bytes !== null)
      clauses.push(`its log has not grown during this wait (${o.bytes} bytes)`)
  }
  if (secondWalk)
    clauses.push(
      `the first walk in this command has finished (${secondWalk.tally}); the command started a ` +
        'second run in this command; collect its result to compare the executions',
    )
  const counter = secondWalk ? null : logProgress(o.slice)
  if (counter) {
    clauses.push(`its log is at ${counter.done} of ${counter.total}`)
    // The rate is the task's own elapsed time, never this call's wait: with no
    // start stamp, "34 tests in the 290 s I just waited" would be reported as the
    // speed of a suite that has been walking for ten minutes.
    if (sinceStart !== null && counter.done > 0 && counter.done < counter.total) {
      const leftMs = Math.round((sinceStart * (counter.total - counter.done)) / counter.done)
      clauses.push(
        leftMs <= o.ceilingMs
          ? `about ${durationText(leftMs)} left at that rate — one more wait covers it`
          : `about ${durationText(leftMs)} left at that rate (${Math.ceil(leftMs / o.ceilingMs)} more waits)`,
      )
    }
  }
  return clauses
}

/**
 * One sentence from clauses: joined by "; ", capitalised and punctuated once.
 *
 * @param clauses - The facts to state, each in its own clause.
 * @returns The sentence, or '' when there is nothing to say.
 */
function runningNote(clauses: string[]): string {
  if (!clauses.length) return ''
  const joined = clauses.join('; ')
  return `${joined[0].toUpperCase()}${joined.slice(1)}.`
}

/**
 * The background task a leading `sleep` was about to peek at, and its state now — or null when the
 * command has no task of this process's to report, in which case the sleep runs as written (the
 * tool's own budget bounds it, as before).
 *
 * One run hand-polled with `sleep N; tail …`
 * three times. The state the executor wanted was always one the platform already held: two tasks
 * had ended 0.1 s in (exit 127, and `Error: No tests found`) and the third was live at 72 of 139
 * with failures the log already carried. So a command that opens with a long sleep is answered
 * from the same reads `wait_for_task` makes — the exit file, and the failure-lines-plus-tail slice
 * of the log — and the sleep is dropped.
 *
 * The command names WHAT it is peeking at (`/tmp/<id>.log`, or the file the task redirects its own
 * output to), and that task is the answer whether it has ended or not: the two dead peeks are
 * exactly this shape. With no name to follow, the newest LIVE task is the answer — the point of
 * the rule is that a sleep never outlives a run it could have been waiting on — and with no live
 * task there is nothing to report.
 *
 * @param backend - The execution backend the task runs on.
 * @param command - The command whose leading sleep is being replaced.
 * @param seconds - The seconds that leading sleep asked for.
 * @param ceilingMs - The wait ceiling a `wait_for_task` would have, so the ETA it states is the
 *   one an actual wait would act on.
 * @returns One sentence naming the task's state and how to get its result, plus the log slice the
 *   caller attaches as `outputSoFar`; null when no task answers this command.
 */
async function backgroundTaskState(
  backend: ExecutionBackend,
  command: string,
  seconds: number,
  ceilingMs: number,
): Promise<{ note: string; slice: string } | null> {
  // Only this project's tasks: the registry holds every project's, newest last. Bounded, because
  // each candidate is one test in the ownership probe.
  const recent = [...runByTask.keys()].slice(-64)
  if (!recent.length) return null
  const owned = await ownedTaskIds(backend, recent)
  if (!owned?.size) return null
  const ids = recent.filter((id) => owned.has(id))
  const exitCodeOf = async (id: string): Promise<number | null> => {
    try {
      return exitCodeIn(await backend.readFile(`/tmp/${id}.exit`))
    } catch (_error) {
      // No exit file yet: the task is still running. Not an error.
      return null
    }
  }
  const names = (id: string): boolean => {
    if (command.includes(`/tmp/${id}.log`)) return true
    const own = outputFileByTask.get(id)
    return own !== undefined && command.includes(own)
  }
  // A task is only a candidate to WAIT on while it is still walking: the exit file and the same
  // end test `wait_for_task` applies both say when it ended, so a sleep is never held for a handle
  // whose run is already over (m182 +30:25: `sleep 240; tail /tmp/full-run.log` was answered "is
  // live" for a task that had ended 20 s after it started).
  const stateOf = async (
    id: string,
  ): Promise<{ id: string; ended: boolean; exitCode: number | null }> => {
    // A launch that ended in `&` writes its exit file at once with the launch's own status; that
    // is an acknowledgement, and the task's end is read from its own output instead.
    const exitCode = detachedByTask.has(id) ? null : await exitCodeOf(id)
    if (exitCode !== null) return { id, ended: true, exitCode }
    return { id, ...(await taskEndState(backend, id)) }
  }
  const newestFirst = [...ids].reverse()
  const namedId = newestFirst.find(names)
  let target: { id: string; ended: boolean; exitCode: number | null } | null = namedId
    ? await stateOf(namedId)
    : null
  if (!target) {
    // Bounded: a long session can leave many finished tasks behind, and each look costs a read.
    for (const id of newestFirst.slice(0, 8)) {
      const state = await stateOf(id)
      if (!state.ended) {
        target = state
        break
      }
    }
  }
  if (!target) return null
  let slice = ''
  try {
    const r = await backend.run(
      runningOutputSliceCommand(`/tmp/${target.id}.log`, outputFileByTask.get(target.id)),
      { timeout: 5_000 },
    )
    slice = r.stdout ?? ''
  } catch (_error) {
    // No slice: the note still says the task's state and how to get its result.
  }
  const secondsText = `Did not sleep ${Math.round(seconds)} s: background task \`${target.id}\``
  if (!target.ended) {
    const facts = waitProgressClauses({
      taskId: target.id,
      slice,
      stillWriting: false,
      bytes: null,
      ceilingMs,
      waitedMs: 0,
      observationMs: 0,
    })
    const failures = slice.trim() ? '; the failures already in its log are in outputSoFar' : ''
    return {
      note:
        `${secondsText} is live (${facts.join('; ')})${failures} — ` +
        `\`wait_for_task ${target.id}\` returns its result the moment it ends.`,
      slice,
    }
  }
  const counter = logProgress(slice)
  const progress = counter ? `, at ${counter.done} of ${counter.total} in its log` : ''
  const failures = slice.trim() ? '; the failures in its log are in outputSoFar' : ''
  // No exit file and no code in the run's own output: it ended and there is no verdict to invent.
  const verdict =
    target.exitCode === null
      ? 'no exit code — its process is gone and its output recorded none'
      : `exit code ${target.exitCode}`
  return {
    note:
      `${secondsText} had already ended (${verdict})${progress}${failures} — ` +
      `\`wait_for_task ${target.id}\` returns its result now.`,
    slice,
  }
}
import { isPlatformProofLaunch, type RunEnvSetting, suiteCommandTarget } from './suite-overlap.js'
import { diagnosisTraceCommand, namesNoRetries } from './trace-artifacts.js'
import type { ExecutionBackend, ToolBuildConfig } from './types.js'
import {
  addedRedactionMask,
  BRACE_GLOB_HINT,
  checkBlockedCommand,
  commandStartsWithCdInto,
  declaredBudgetSeconds,
  DEFAULT_SEARCH_EXCLUDED_DIRS,
  directoryReadHint,
  earlyReturnCause,
  emptyCallError,
  expandBraceGlob,
  failureCausesNote,
  findPathArgs,
  findPatternArgs,
  fusedLine,
  htmlOutline,
  isCommandTimeout,
  isEnvFilePath,
  isOutsideRoot,
  isPlaywrightRunCommand,
  isReadOnlyInspection,
  isSuiteRunCommand,
  linesWithinSerialized,
  literalDirPrefix,
  logShowsInlineFailureBodies,
  MAX_BATCH_READ_FILES,
  MAX_FIND_RESULTS,
  MAX_HTML_INLINE_CHARS,
  MAX_OUTPUT_SIZE,
  MAX_READ_CALL_CHARS,
  MAX_READ_RETURN_CHARS,
  MAX_READ_SIZE,
  MAX_SEARCH_CONTEXT_LINES,
  MAX_SEARCH_RESULTS,
  MAX_WRITE_SIZE,
  outputIsWithheldUntilExit,
  outputRedirectTarget,
  parseCheckCommand,
  parseCheckProblem,
  pathArgError,
  READ_RESULT_ENVELOPE_CHARS,
  redactSecrets,
  redactSecretsInCode,
  type RepeatingFailure,
  repeatingFailure,
  repeatingFailureNote,
  resolvePath,
  RUNNING_FAILURE_LINES,
  runningCauseCommand,
  runningLogReadCommand,
  runningOutputSliceCommand,
  sameModuleNote,
  searchTimeoutError,
  serializedChars,
  shellQuote,
  sliceLines,
  SMALL_FILE_WHOLE_CHARS,
  streamingBackgroundCommand,
  stripControlChars,
  suiteRunBudgetCommand,
  suiteRunConfigCommand,
  type SuiteRunPipelinePlacement,
  suiteRunPipelinePlacement,
  suiteRunPriorityLaunch,
  TOOL_RESULT_CHARS,
  truncateMiddle,
  universalCause,
  whitespaceTolerantReplace,
  withoutSuiteTimeout,
  withPlaywrightRunReport,
} from './utilities.js'

/**
 * How long exec_command waits for a command it backgrounded only because the
 * command asked for more than the tool's ceiling, before handing back a task id.
 */
const OVER_CEILING_GRACE_MS = 45_000

/**
 * How close to this tool's ceiling an executor-written bound has to be before it is read as the
 * ceiling written down rather than a budget for the walk: `timeout 290` beside a 290 s ceiling.
 * The slack covers the rounding an executor does (`timeout 300` for a 290 s budget).
 */
const CEILING_FITTED_SLACK_SECONDS = 30

/**
 * What a run's {@link ToolBuildConfig.suiteBudget} hook actually put on it: the flags and the
 * derived config placed on the runner, the settings the derived config carries, and every setting
 * the run's config still makes different from the suite's.
 */
interface SuiteBudgetOutcome {
  /** The flags written on the runner (`--timeout=15000`). */
  pinned: string[]
  /** The derived config the run was pointed at, or null when none was placed. */
  config: string | null
  /** The settings the derived config pins, by the scan's key. */
  values: Readonly<Record<string, string>>
  /** Every differing setting the consumer's scan reported, pinned or not. */
  drift: Readonly<Record<string, { used: string; suite: string }>>
}

/**
 * The machine-readable mark on a result whose run carried the supplied suite's own settings
 * ({@link ToolBuildConfig.suiteBudget}) — the flags and derived config actually written, every
 * pinned value, and the RESIDUAL drift, so a consumer's notes can treat those settings as equal to
 * the suite's instead of re-reading the config, and can see which ones this run still measures
 * differently.
 *
 * @param outcome - What the placement put on the command.
 * @returns The result field, or nothing when nothing was placed and nothing differs.
 */
function suiteBudgetField(outcome: SuiteBudgetOutcome): Record<string, unknown> {
  const field: Record<string, unknown> = {}
  if (outcome.pinned.length > 0) field.pinned = [...outcome.pinned]
  if (outcome.config !== null) field.config = outcome.config
  // A derived config that was NOT placed carries nothing: its values are then residual drift.
  const values = outcome.config === null ? {} : { ...outcome.values }
  if (Object.keys(values).length > 0) field.values = values
  const carried = new Set([
    ...outcome.pinned.map((flag) => flag.slice(2).split('=')[0] ?? ''),
    ...Object.keys(values),
  ])
  const drift = Object.fromEntries(
    Object.entries(outcome.drift).filter(([key]) => !carried.has(key)),
  )
  if (Object.keys(drift).length > 0) field.drift = drift
  return Object.keys(field).length === 0 ? {} : { suiteBudget: field }
}

/**
 * The closing advice on an over-budget message for a command that is not a test
 * suite: the work it was chaining is what to split.
 */
export const SPLIT_WORK_ADVICE =
  'Run a smaller unit per command (one test file, one build step) instead of chaining ' +
  'a build and a whole suite.'

/**
 * The closing advice on an over-budget message for a command that IS a suite run
 * (Playwright, Vitest, a `hurl` run — {@link isSuiteRunCommand}): its files are not
 * a bigger unit to break up.
 *
 * The wrong advice here is "run a smaller unit": it is the wrong direction for a
 * suite, and measurably so — a run stopped here reports NO tally, so nothing in
 * the result says which test or request hung. The run has to be sent again in the
 * background (off this budget, its output written to a log that can be read
 * mid-run) or, when a consumer knows the runner's per-request limit, with each
 * request bounded. One Hurl run lost 4.8 minutes to a single unanswered request
 * held by hurl's 300 s default per request, ten seconds past this tool's budget.
 */
export const SUITE_OVER_BUDGET_ADVICE =
  'A test suite is not a bigger unit to split: stopped here it reports no tally at all, so nothing ' +
  'in this result says which test or request never finished — run it in the background ' +
  '(`run_in_background`, then `wait_for_task`), which takes it off this budget and writes its output ' +
  "to a log, and read that log (or the app's own log) for what it was waiting on."

/**
 * How long a tree walk (`find_files`, `search_files`) may run before the backend's
 * own deadline stops it. Both tools answer that deadline in their own words
 * (see searchTimeoutError) rather than forwarding the sandbox SDK's `timeoutMs`
 * sentence, which names an option the executor cannot set.
 */
const SEARCH_TIMEOUT_MS = 10_000

/**
 * The include-glob error. It keeps the original character-rule sentence and
 * names the accepted multi-extension form, so a refusal teaches the syntax
 * rather than only reporting that the value was wrong.
 */
const INCLUDE_GLOB_ERROR =
  'Invalid include glob pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ), ' +
  BRACE_GLOB_HINT

/**
 * The `find_files` pattern error. Same shape as {@link INCLUDE_GLOB_ERROR} —
 * the brace sentence is shared, so a brace refusal reads the same in both
 * search tools — with the route-directory note this tool has always carried.
 */
const FIND_PATTERN_ERROR =
  'Invalid pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ) ' +
  '(brackets/parens support Next.js route dirs like [id] or (group)), ' +
  BRACE_GLOB_HINT

/**
 * The `find` predicate for one or more expanded patterns, ORed inside parens
 * when a brace group expanded to more than one.
 *
 * @param patterns - Patterns, each already accepted by the glob character rule.
 * @returns A predicate list for `find`.
 */
function findArgsForPatterns(patterns: string[]): string {
  return joinFindArgs(patterns.map((p) => findPatternArgs(p)))
}

/**
 * Join `find` predicates into one, parenthesising an OR when a brace group
 * expanded to more than one alternative.
 *
 * @param args - One predicate expansion per alternative.
 * @returns The predicate text.
 */
function joinFindArgs(args: string[]): string {
  return args.length === 1 ? args[0] : `\\( ${args.join(' -o ')} \\)`
}
/**
 * The share of its budget a command must use before the "you asked for more than
 * this tool's ceiling" note is worth attaching. Below it the clamp changed nothing
 * about the run, and the line reads as a warning about work that had already
 * finished (a Hurl run of 25 s against a 290 s ceiling carried the note).
 */
const CEILING_NOTE_MIN_USED = 0.5

/** Options for {@link moleculeDistReadNote}. */
export interface MoleculeDistReadNoteOptions {
  /** Parsed `exports` map from the installed package's `package.json`, when available. */
  readonly packageExports?: Record<string, unknown> | null
}

/** Resolved public import metadata for a file inside `node_modules/@molecule/<pkg>/dist/`. */
interface ResolvedMoleculeDistImport {
  readonly rootPkg: string
  readonly importPath: string
  readonly relFile: string
  readonly isDts: boolean
  readonly isSubpath: boolean
  readonly verifiedByExports: boolean
}

/** Strips compiled JavaScript/declaration extensions so `.js` and `.d.ts` targets match cleanly. */
function stripCompiledExt(relPath: string): string {
  return relPath
    .replace(/\.map$/, '')
    .replace(/\.d\.[cm]?ts$/, '')
    .replace(/\.[cm]?jsx?$/, '')
}

/** Recursively collects string export target paths from a `package.json` `exports` entry. */
function collectExportTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out)
    return
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectExportTargets(entry, out)
    }
  }
}

/** Matches a relative `./dist/...` path against a `package.json` `exports` map. */
function matchPackageExportKey(
  relFromPkg: string,
  packageExports: Record<string, unknown>,
): string | null {
  const relNorm = relFromPkg.startsWith('./') ? relFromPkg : `./${relFromPkg}`
  const relStem = stripCompiledExt(relNorm)
  let rootMatch: string | null = null
  let wildcardMatch: string | null = null

  for (const [key, value] of Object.entries(packageExports)) {
    if (key === './package.json' || (!key.startsWith('.') && key !== '.')) continue
    const targets: string[] = []
    collectExportTargets(value, targets)
    for (const rawTarget of targets) {
      const targetNorm = rawTarget.startsWith('./') ? rawTarget : `./${rawTarget}`
      if (targetNorm === relNorm || stripCompiledExt(targetNorm) === relStem) {
        if (key === '.') {
          rootMatch = '.'
        } else {
          return key
        }
      }
      if (!wildcardMatch && key.includes('*') && targetNorm.includes('*')) {
        const starIdx = targetNorm.indexOf('*')
        const prefix = targetNorm.slice(0, starIdx)
        const suffix = targetNorm.slice(starIdx + 1)
        const suffixStem = stripCompiledExt(suffix)
        if (relNorm.startsWith(prefix) && relNorm.endsWith(suffix)) {
          const captured = relNorm.slice(prefix.length, relNorm.length - suffix.length)
          if (captured.length > 0) wildcardMatch = key.replace('*', captured)
        } else if (relStem.startsWith(prefix) && relStem.endsWith(suffixStem)) {
          const captured = relStem.slice(prefix.length, relStem.length - suffixStem.length)
          if (captured.length > 0) wildcardMatch = key.replace('*', captured)
        }
      }
    }
  }

  return wildcardMatch ?? rootMatch
}

/** Resolves the public `@molecule/<pkg>[/<subpath>]` import specifier for a `dist/` read path. */
function resolveMoleculeDistImport(
  path: string,
  packageExports?: Record<string, unknown> | null,
): ResolvedMoleculeDistImport | null {
  const match = /node_modules\/@molecule\/([a-z0-9-]+)\/dist\/(.+)$/.exec(path)
  if (!match) return null
  const rootPkg = `@molecule/${match[1]!}`
  const relFile = match[2]!
  const isDts = /\.d\.[cm]?ts$/.test(relFile)

  if (packageExports && typeof packageExports === 'object') {
    const matchedKey = matchPackageExportKey(`./dist/${relFile}`, packageExports)
    if (matchedKey && matchedKey !== '.') {
      const sub = matchedKey.replace(/^\.\//, '')
      return {
        rootPkg,
        importPath: `${rootPkg}/${sub}`,
        relFile,
        isDts,
        isSubpath: true,
        verifiedByExports: true,
      }
    }
    return {
      rootPkg,
      importPath: rootPkg,
      relFile,
      isDts,
      isSubpath: false,
      verifiedByExports: true,
    }
  }

  const stem = stripCompiledExt(relFile).replace(/\/index$/, '')
  if (!stem || stem === 'index') {
    return {
      rootPkg,
      importPath: rootPkg,
      relFile,
      isDts,
      isSubpath: false,
      verifiedByExports: false,
    }
  }
  return {
    rootPkg,
    importPath: `${rootPkg}/${stem}`,
    relFile,
    isDts,
    isSubpath: true,
    verifiedByExports: false,
  }
}

/** True when a path points to a compiled JS or declaration file inside `node_modules/.../dist/`. */
function isNodeModulesCompiledDistPath(path: string): boolean {
  return /node_modules\/(?:@[^/]+\/)?[^/]+\/dist\/.*\.(?:[cm]?jsx?|d\.[cm]?ts)$/.test(path)
}

/**
 * The steer attached to a SUCCESSFUL read of a package's built output. Carried
 * as `distNote` rather than merged into `note` so a host that has
 * `read_molecule_doc` can supersede it without string-matching.
 *
 * Preserves public subpath identity (such as `@molecule/api-static-site/annotated`
 * or `@molecule/app-margin-notes-html/testing`) instead of redirecting subpath
 * reads to root package docs, avoids claiming `.d.ts` declarations are generated
 * from README prose, and preserves explicit implementation reads via targeted
 * line ranges.
 *
 * @param path - The resolved path that was read.
 * @param options - Optional parsed `package.json` `exports` map for authoritative subpath resolution.
 * @returns The note, or null when the path is not inside a package's `dist`.
 */
export function moleculeDistReadNote(
  path: string,
  options?: MoleculeDistReadNoteOptions,
): string | null {
  const info = resolveMoleculeDistImport(path, options?.packageExports)
  if (!info) return null

  const implSuffix = info.isDts
    ? ''
    : '; keep targeted line-range reads here only if you specifically need runtime implementation details'

  if (info.isSubpath && info.verifiedByExports) {
    const kindLabel = info.isDts ? 'compiled declarations' : 'compiled dist'
    return (
      `This is ${info.importPath}'s ${kindLabel}. ` +
      `Use read_molecule_doc("${info.importPath}") with \`symbols\` or \`section\` for targeted subpath API docs and examples${implSuffix}.`
    )
  }

  if (info.isSubpath && !info.verifiedByExports) {
    const kindLabel = info.isDts ? 'compiled declarations' : 'compiled dist'
    return (
      `This is ${kindLabel} at ${info.importPath} (${info.relFile}). ` +
      `Use read_molecule_doc("${info.importPath}") for subpath API docs if exported, or read_molecule_doc("${info.rootPkg}") with \`symbols\` or \`section\` for root package docs${implSuffix}.`
    )
  }

  const kindLabel = info.isDts ? 'compiled declarations' : 'compiled dist'
  return (
    `This is ${info.rootPkg}'s ${kindLabel}. ` +
    `Use read_molecule_doc("${info.rootPkg}") with \`symbols\` or \`section\` for public API docs and examples${implSuffix}.`
  )
}

/**
 * The command that reads a REGISTERED background task's own log as one bounded contiguous window
 * ({@link runningLogReadCommand}), with the file its launch redirects to when the launch recorded
 * one.
 *
 * The task id is the ownership: it is the handle `wait_for_task` returned, `/tmp/${taskId}.log` is
 * the log this platform's launcher writes for it, and the redirect target is the file this
 * process's own launch registered for that id — never a path parsed out of a command by the
 * caller. A diagnosis that reads a running walk must not build a `/tmp` path of its own
 * (a wait's DISPLAY gets diagnosed as if it were the log).
 *
 * @param taskId - The `mol-bg-…` handle the wait returned.
 * @returns The read command, or null when the handle is not a task id this platform minted.
 */
export function registeredTaskLogCommand(taskId: string): string | null {
  if (!TASK_ID.test(taskId)) return null
  return runningLogReadCommand(`/tmp/${taskId}.log`, outputFileByTask.get(taskId))
}

/**
 * What the filesystem says about a write target under `node_modules` — the half
 * of the decision a path's spelling cannot make.
 *
 * @remarks
 * A path that reads `node_modules` is not necessarily an install: a run links
 * `node_modules` beside its e2e copy to borrow the hoisted tree, and that link
 * is its own. A run that made exactly that link found it dangling (everything was
 * hoisted to `/workspace/node_modules`) and was refused three times for trying to
 * remove it — 40 s and a "3rd time this turn … ask the user" escalation, in an
 * unattended run, over a broken symlink in the run's own scratch directory. So the
 * guard asks what is there.
 */
export interface InstalledPackageFacts {
  /** Whether the `node_modules` entry the path goes through is a symbolic link. */
  readonly symlink: boolean
  /** Whether a package is really installed there: a `package.json` resolves under the entry. */
  readonly installed: boolean
}

/**
 * Looks at the filesystem for {@link InstalledPackageFacts}.
 *
 * The guard cannot `stat` the path itself: the tools act through a backend (a
 * sandbox over the network for the fleet), so the caller — which holds that
 * backend — supplies the look. {@link shellInstalledPackageProbe} builds one
 * from any shell runner.
 */
export type InstalledPackageProbe = (path: string) => Promise<InstalledPackageFacts>

/**
 * The `node_modules` entry a path goes through, and the package name after it
 * (`null` when the path IS the entry).
 *
 * @param path - An absolute path.
 * @returns The entry and the name, or null when no `node_modules` component is in the path.
 */
function nodeModulesParts(path: string): { entry: string; name: string | null } | null {
  // A path may sit in a NESTED node_modules (`app/node_modules/...`) as well as the
  // hoisted root one: both can be installed trees.
  const at = /(?:^|\/)node_modules(?:\/|$)/.exec(path)
  if (!at) return null
  const head = path.slice(0, at.index)
  const entry = `${head}${head === '' || head.endsWith('/') ? '' : '/'}node_modules`
  const named = /node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(path.slice(at.index))
  return { entry, name: named?.[1] ?? null }
}

/**
 * Build an {@link InstalledPackageProbe} from a shell runner (a backend's
 * `run`, or a sandbox's `exec`): one command reports whether the entry is a
 * link and whether a `package.json` resolves under it.
 *
 * @param run - Runs a command where the path lives.
 * @returns The probe.
 */
export function shellInstalledPackageProbe(
  run: (command: string) => Promise<{ stdout?: string } | null | undefined>,
): InstalledPackageProbe {
  return async (path: string): Promise<InstalledPackageFacts> => {
    const parts = nodeModulesParts(path)
    if (!parts) return { symlink: false, installed: false }
    const { entry, name } = parts
    // A bare `@scope` is not a package, but removing it takes every package under
    // it: treat the scope directory like the entry itself and look beneath it.
    const scopeOnly = name !== null && /^@[^/]+$/.test(name)
    const install =
      name !== null && !scopeOnly
        ? `if [ -e ${shellQuote(`${entry}/${name}/package.json`)} ]; then echo installed; fi`
        : `if find ${shellQuote(name === null ? entry : `${entry}/${name}`)} -maxdepth 3 -name package.json -print -quit 2>/dev/null | grep -q .; then echo installed; fi`
    const out = String(
      (await run(`if [ -L ${shellQuote(entry)} ]; then echo symlink; fi; ${install}`))?.stdout ??
        '',
    )
    return { symlink: out.includes('symlink'), installed: out.includes('installed') }
  }
}

/**
 * The refusal for a write whose target is inside an INSTALLED package, or null
 * when the path is not under `node_modules` or nothing is installed there.
 *
 * `node_modules` is not the project's code: nothing written there survives the
 * next install, no deploy carries it, and a sandbox whose dependency tree is
 * shared (the pre-installed superset) breaks every other run through it. A
 * `write_file` on
 * `node_modules/@molecule/api-resource-comment/dist/numbers.d.ts`, made while
 * reading the package's declarations, clobbered its runtime module a call later
 * (`module.exports = {}` over the ESM handler its own code imports) — the write
 * answered `ok: true`, and 18 s went to noticing, `npm pack`-ing the package and
 * putting the file back. Reading these files stays allowed (that is how the
 * declarations above are read at all).
 *
 * What is protected is the INSTALL, not the spelling: the decision comes from
 * {@link InstalledPackageFacts}, never from the path alone (see the symlink case above). Three
 * things are the run's own to remove or replace —
 *
 * - a `node_modules` that is a SYMLINK: `rm`/`unlink` removes the link, never the
 *   tree it points at, so a link the run made cannot clobber anything;
 * - anything under the run's own `.mol-scratch/` directory;
 * - a `node_modules` with no `package.json` under it (nothing was ever installed).
 *
 * A path INSIDE the link is still decided by what resolves there: a link into a
 * real tree is refused, because removing or writing through it reaches the
 * install.
 *
 * The restore route is named because the model that has ALREADY clobbered a file
 * (this refusal is too late for it) is the one who needs it, and because the
 * obvious repair — `npm install <pkg>` — is itself refused in the pre-installed
 * sandbox. `npm pack` + a `tar` extraction over the package directory is the
 * repair both guards leave alone.
 *
 * @param path - An absolute path a tool is about to write.
 * @param probe - Looks at the filesystem where the path lives.
 * @returns The one-line refusal naming the package, or null when nothing is installed there.
 */
export async function installedPackageWriteRefusal(
  path: string,
  probe?: InstalledPackageProbe,
): Promise<string | null> {
  const parts = nodeModulesParts(path)
  if (!parts) return null
  const { entry, name } = parts
  // The run's own scratch directory is the run's to clean: the platform tells it
  // to put throwaway work there (system prompt, "Throwaway probes go in
  // `.mol-scratch/`"), so nothing in it is the pre-installed tree.
  if (/(?:^|\/)\.mol-scratch(?:\/|$)/.test(path)) return null
  // No probe, or a probe that could not answer: keep the old, conservative
  // reading (everything under node_modules is an install).
  const facts = probe ? await probe(path).catch((_error) => null) : null
  const symlink = facts?.symlink ?? false
  const installed = facts?.installed ?? true
  // The entry itself — the link (or a tree with nothing in it) the run may take
  // away. Removing a symlink deletes the LINK only; its target is untouched.
  if (name === null && (symlink || !installed)) return null
  // A path under the entry: `installed` resolved through any link, so it is true
  // exactly when a write here would land in a real installation.
  if (name !== null && !installed) return null
  const dir = name ? `${entry}/${name}` : null
  const what = name ? `the installed package ${name}` : 'an installed node_modules tree'
  const change =
    'Installed packages are read-only: the next install replaces that file and a deploy never ' +
    'carries it. Change its behaviour from your app instead (its options, your own handler, a ' +
    'bond), and where the package itself is wrong, report it rather than patching it here. ' +
    'Reading these files is fine.'
  const restore =
    name && dir
      ? ` If you have already overwritten one there, restore the package before anything else: ` +
        `\`npm pack ${name}@<version>\` (the version is in ${dir}/package.json), then ` +
        `\`tar -xzf <the tarball npm pack printed> --strip-components=1 -C ${dir}\` — never a hand-edit.`
      : ''
  return `Not written: ${path} is inside ${what} (node_modules). ${change}${restore}`
}

/** How many failing replacements one refusal names before it stops listing. */
const MAX_REPORTED_REPLACEMENT_FAILURES = 5

/**
 * The one refusal a batch `edit_file` gets, naming EVERY replacement that did not
 * match — each with the same detail a lone failure gets (which replacement, the
 * head of its old_string, where it diverges from the file).
 *
 * A batch is applied all-or-nothing, so one bad `old_string` means none of the
 * others were applied either: they are not "the rest, which worked", they are
 * unchecked work the model will otherwise re-send as-is. Naming one per round trip
 * costs two full re-sends of a six-replacement batch — the second bad hunk is not
 * reported until the first is fixed, 7 s later.
 *
 * @param path - The file the batch targets (nothing was written to it).
 * @param total - How many replacements the batch carried.
 * @param failures - Every failing replacement, in batch order.
 * @returns The error message.
 */
function batchFailureError(
  path: string,
  total: number,
  failures: ReadonlyArray<{ index: number; start: string; message: string }>,
): string {
  // A single replacement keeps the message it has always had: "Replacement 1 of 1"
  // is noise, and the failure of a lone edit is not a batch problem.
  if (total === 1 && failures.length === 1) return failures[0].message
  const shown = failures.slice(0, MAX_REPORTED_REPLACEMENT_FAILURES)
  const omitted = failures.length - shown.length
  const blocks = shown.map(
    (f) =>
      `Replacement ${f.index} of ${total} failed` +
      (f.start ? ` (its old_string starts "${f.start}")` : '') +
      `:\n${f.message}`,
  )
  return (
    `edit_file (${
      path
    }): nothing was written: ${failures.length} of the ${total} replacements do not match the file, and the batch is all-or-nothing, so re-send it with every one of these fixed.\n\n` +
    blocks.join('\n\n') +
    (omitted > 0
      ? `\n\n(${omitted} more replacement${omitted === 1 ? '' : 's'} also failed and are not shown.)`
      : '')
  )
}

/**
 * Delays between retries of the symlink guard while a sandbox's command channel is
 * still attaching: four attempts over roughly 2.6 s (plus the commands' own time),
 * which covers the span a freshly claimed E2B sandbox answers `SandboxNotFoundError`
 * before its exec channel is usable. A plain slow
 * answer keeps the single 300 ms retry instead — a sandbox that is gone does not
 * come back inside five seconds.
 */
const SANDBOX_STARTING_BACKOFF_MS: readonly number[] = [300, 800, 1_500]

/** The refusal for a file path that resolves outside the project root (a symlink). */
const OUTSIDE_WORKSPACE_ERROR = 'Access denied: path resolves outside the project workspace'

/**
 * Whether an error from the sandbox's command channel says the sandbox is still
 * STARTING rather than gone for good.
 *
 * A sandbox created seconds earlier answers `SandboxNotFoundError` ("Sandbox is
 * probably not running anymore") until its channel attaches, and that message names
 * the worse of the two causes — so a file tool refused it as if the sandbox were
 * dead. These shapes are retried; anything else keeps the one quick retry.
 *
 * @param error - The error thrown by `backend.run`.
 * @returns True when the sandbox looks like it is still coming up.
 */
function sandboxStillStarting(error: unknown): boolean {
  const err = error as { name?: unknown; message?: unknown } | null | undefined
  const name = typeof err?.name === 'string' ? err.name : ''
  const message = typeof err?.message === 'string' ? err.message : ''
  if (/^SandboxNotFound(?:Error)?$/i.test(name)) return true
  return /not (?:found|running)|notfound|not attached|still starting/i.test(`${name} ${message}`)
}

/**
 * The most entries a bounded `list_files` result lists. A package catalog is not read entry by
 * entry — the executor wants one package it can name — so the summary keeps enough names to show
 * the naming pattern and no more.
 */
const LIST_FILES_HEAD_ENTRIES = 20

/**
 * The line a package-catalog listing carries instead of a catalog's worth of names: a directory
 * of 1,032 names answers no question, while `find_package` answers the one that was asked.
 */
const MOLECULE_CATALOG_POINTER =
  'use find_package(query) to search the @molecule catalog by what you need, and ' +
  'read_molecule_doc(name) for one package'

/**
 * Which package catalog a `list_files` path is, when it is one: the `@molecule` scope (1,032
 * package directories, ~53 KB of names in one plan-phase call) or the `node_modules` root
 * above it.
 *
 * @param path - A resolved (absolute, normalized) directory path.
 * @returns `'molecule'` for the `@molecule` scope, `'packages'` for a `node_modules` root, or null.
 */
function packageCatalog(path: string): 'molecule' | 'packages' | null {
  if (/(^|\/)node_modules\/@molecule$/.test(path)) return 'molecule'
  if (/(^|\/)node_modules$/.test(path)) return 'packages'
  return null
}

/**
 * Build a complete set of AI agent tools bound to an execution backend.
 *
 * @param backend - The execution environment (sandbox or local filesystem)
 * @param config - Optional configuration for security, callbacks, and tool selection
 * @returns Array of AITool objects ready to pass to an AI provider
 */
export function buildTools(backend: ExecutionBackend, config?: ToolBuildConfig): AITool[] {
  const {
    include,
    exclude,
    pathGuards = true,
    symlinkGuards = false,
    redactSecrets: doRedact = true,
    blockDangerousCommands = false,
    blockCommand,
    execTimeoutMs = 120_000,
    commandBudgetMs,
    waitBudgetMs,
    overCeilingGraceMs = OVER_CEILING_GRACE_MS,
    searchExcludedDirs,
    outlineLargeHtml,
    excludedTestTitles,
    requiredSuiteEnv,
    suiteRunMs,
    onAfterWrite,
    prepareBackgroundScript,
    onFileDiff,
    onFileChange,
  } = config ?? {}
  // A host may opt into a longer background wait without lengthening foreground commands.
  // Unset is deliberately the old expression, so every other host keeps its exact ceiling.
  const waitCeilingMs =
    waitBudgetMs === undefined
      ? Math.max(5_000, (commandBudgetMs ?? 290_000) - 10_000)
      : Math.max(5_000, waitBudgetMs)

  // Directory URLs and backend callers can supply trailing slashes or dot
  // segments. Compare every lexical and realpath guard against the same root.
  const root = posix.resolve(backend.projectRoot)

  // A host-filesystem backend with escape guards off is the combination the
  // audit flagged: `pathGuards` off lets `..` paths out of the workspace,
  // and `symlinkGuards` off lets a workspace SYMLINK redirect reads/writes
  // anywhere on the host (npm-workspace layouts are full of such symlinks).
  // Defaults are deliberately unchanged — but the state must be LOUD, not
  // silent: one warn per buildTools() call, naming the exact gaps.
  if (backend.hostFs && (!pathGuards || !symlinkGuards)) {
    const off = [!pathGuards ? '`pathGuards`' : null, !symlinkGuards ? '`symlinkGuards`' : null]
      .filter(Boolean)
      .join(' and ')
    console.warn(
      `[ai-tools] ${off} disabled on a LOCAL-HOST backend (root ${backend.projectRoot}) — ` +
        'model-driven file operations can escape the workspace via `..` paths or symlinks ' +
        'into the host filesystem. Contained agent runs should use the sandbox backend; ' +
        'host runs should enable both guards.',
    )
  }

  // One synchronized excluded-dir set for BOTH search tools (VS Code
  // `search.exclude` semantics). Names are validated defensively — they are
  // interpolated into shell commands, so anything outside the safe charset is
  // dropped rather than quoted around.
  const excludedDirs = (
    searchExcludedDirs && searchExcludedDirs.length > 0
      ? searchExcludedDirs
      : DEFAULT_SEARCH_EXCLUDED_DIRS
  ).filter((d) => /^[A-Za-z0-9._-]+$/.test(d))
  /**
   * The excluded dirs for a search rooted at `path`. Inside an installed
   * package the build output IS the code: excluding `dist` there returned
   * nothing for `IconName` in `node_modules/@molecule/app-icons` (it lives in
   * `dist/types.d.ts`).
   *
   * @param path - The resolved search root.
   * @returns The dir names to skip below it.
   */
  const excludesFor = (path: string): string[] =>
    /(?:^|\/)node_modules(?:\/|$)/.test(path)
      ? excludedDirs.filter((d) => d !== 'dist')
      : excludedDirs
  const grepExcludeArgs = (path: string): string =>
    excludesFor(path)
      .map((d) => `--exclude-dir=${shellQuote(d)}`)
      .join(' ')
  // Pruned BELOW the root only (-mindepth 1): a `-not -path '*/node_modules/*'`
  // filter matched every result of a search rooted inside node_modules and
  // returned none.
  const findPruneArgs = (path: string): string => {
    const dirs = excludesFor(path)
    if (dirs.length === 0) return ''
    return `-mindepth 1 \\( -type d \\( ${dirs.map((d) => `-name ${shellQuote(d)}`).join(' -o ')} \\) -prune \\) -o`
  }

  // ── Path helpers ───────────────────────────────────────────────

  /**
   * After a write or edit, parse the file and hand the error back IN THE SAME
   * RESULT. An edit that leaves a file unparsable used to surface only at the
   * next build or type-check, minutes and many calls later — x13 (2026-09-22)
   * mangled a template literal in `scripts/prerender.mjs`, the site stopped
   * building, and the fix round spent 500 calls on the fallout. `node --check`
   * is ~50 ms; the executor sees the exact line while the edit is still in
   * front of it. The same check names a same-name sibling that answers this
   * file's import ({@link sameModuleNote}).
   */
  async function syntaxErrorAfterWrite(
    path: string,
    checked?: { stdout: string; stderr: string; exitCode: number } | null,
  ): Promise<{ syntaxError?: string; sameModuleNote?: string }> {
    const command = parseCheckCommand(path)
    if (!command) return {}
    const result =
      checked ??
      // The check run is optional diagnostics on an already-successful write;
      // a check that cannot run simply reports no problem.
      (await backend
        .run(command, { cwd: path.slice(0, path.lastIndexOf('/')) || '/', timeout: 15_000 })
        .catch((_error) => null))
    const problem = result ? parseCheckProblem(result) : null
    // JSX in a `.ts` file parses as a type assertion and fails on the first
    // attribute — `Expected ">" but found "className"` — which does not say the
    // file just needs to be `.tsx` (X1 flash-m28: three writes and 2.5 minutes).
    const jsxInTs =
      problem !== null && /\.ts$/.test(path) && /Expected ">" but found|JSX/i.test(problem)
        ? '\nThis looks like JSX in a `.ts` file: JSX only parses in a `.tsx` file — rename it (and its imports keep the `.js` extension).'
        : ''
    const sibling = result ? sameModuleNote(path, result.stdout) : null
    return {
      ...(problem
        ? {
            syntaxError: `The file no longer parses after this change — fix it before anything else, every build and test fails until it does:\n${problem}${jsxInTs}`,
          }
        : {}),
      ...(sibling ? { sameModuleNote: sibling } : {}),
    }
  }

  /**
   * Resolve a workspace-relative path using optional path guards.
   *
   * @param path - Relative or absolute path requested by the tool input.
   * @param use - Whether the path is a file target or the command's working directory.
   * @returns A normalized path honoring `pathGuards` and the backend root.
   */
  function resolve(path: string, use: 'file' | 'cwd' = 'file'): string {
    if (pathGuards && typeof path === 'string' && isOutsideRoot(path, root)) {
      throw new ToolInputError(
        use === 'cwd'
          ? `\`cwd\` must be inside the workspace (${root}); ${path} is outside it — ` +
              `leave \`cwd\` unset and start the command with \`cd ${path} && \`.`
          : `${path} is outside the workspace (${root}). The file tools only reach files inside it — ` +
              `read or list anything else with exec_command (e.g. \`cat ${path}\` or \`ls ${path}\`).`,
      )
    }
    return pathGuards ? resolvePath(path, root) : path
  }

  /**
   * The working directory an `exec_command` runs in, from its optional `cwd`.
   *
   * A `cwd` outside the workspace is refused — unless the command itself
   * already opens with `cd <that same directory>`, in which case the command
   * needs no `cwd` and runs from the root exactly as the refusal would have
   * advised (an executor told to start a command with a `cd` its command already started with).
   *
   * @param requested - The `cwd` the tool input carried.
   * @param command - The command the tool input carried.
   * @returns The directory to run in.
   */
  function resolveExecCwd(requested: string, command: unknown): string {
    if (
      pathGuards &&
      typeof requested === 'string' &&
      isOutsideRoot(requested, root) &&
      typeof command === 'string' &&
      commandStartsWithCdInto(command, requested, root)
    ) {
      return root
    }
    return resolve(requested, 'cwd')
  }

  /**
   * Resolve the path a WRITING tool was given, refusing a target inside an
   * installed package ({@link installedPackageWriteRefusal}). Reads are not sent
   * through this: reading `node_modules` is how a package's declarations are
   * read at all, and only the write is unrecoverable.
   *
   * @param path - Relative or absolute path requested by the tool input.
   * @returns The normalized path, when writing it is allowed.
   */
  async function resolveWrite(path: string): Promise<string> {
    const resolved = resolve(path)
    // The guard decides from what is installed where the path lives, so the
    // backend is asked (one command, only for a path that names node_modules).
    const refusal = await installedPackageWriteRefusal(
      resolved,
      shellInstalledPackageProbe((command) => backend.run(command, { timeout: 8000 })),
    )
    if (refusal) throw new ToolInputError(refusal)
    return resolved
  }

  /** Minimum lines per window before two consecutive sequential reads count as file paging. */
  const SEQUENTIAL_PAGE_MIN_LINES = 40
  /** Minimum consecutive sequential windows and cumulative line span before smaller windows count as paging. */
  const SEQUENTIAL_CHAIN_MIN_WINDOWS = 3
  const SEQUENTIAL_CHAIN_MIN_LINES = 60

  interface WindowSpan {
    offset: number
    end: number
    lines: number
  }

  interface WindowReadRecord {
    content: string
    windows: WindowSpan[]
  }

  /**
   * Returns `true` when `next` steps forward sequentially from `prev` (contiguous or slightly
   * overlapping) and extends past `prev.end`.
   *
   * @param prev - Previous windowed read span.
   * @param next - Current windowed read span.
   * @returns Whether `next` sequentially continues `prev`.
   */
  function isSequentialContinuation(prev: WindowSpan, next: WindowSpan): boolean {
    return next.offset > prev.offset && next.offset <= prev.end + 1 && next.end > prev.end
  }

  /**
   * Returns `true` when prior windowed reads and `current` form repeated sequential paging
   * (either two consecutive page-sized windows or a 3+ window sequential scan spanning at least
   * {@link SEQUENTIAL_CHAIN_MIN_LINES} lines), as opposed to narrow targeted reads.
   *
   * @param previous - Recorded windowed spans for the same unchanged file version.
   * @param current - Current windowed read span.
   * @returns Whether the pattern indicates repeated sequential paging.
   */
  function isRepeatedSequentialPaging(
    previous: readonly WindowSpan[],
    current: WindowSpan,
  ): boolean {
    if (previous.length === 0) return false
    const last = previous[previous.length - 1]
    if (!isSequentialContinuation(last, current)) return false
    if (last.lines >= SEQUENTIAL_PAGE_MIN_LINES && current.lines >= SEQUENTIAL_PAGE_MIN_LINES) {
      return true
    }
    let chainCount = 2
    let chainStart = last.offset
    let cursor = last
    for (let i = previous.length - 2; i >= 0; i--) {
      const candidate = previous[i]
      if (!isSequentialContinuation(candidate, cursor)) break
      chainCount += 1
      chainStart = candidate.offset
      cursor = candidate
    }
    return (
      chainCount >= SEQUENTIAL_CHAIN_MIN_WINDOWS &&
      current.end - chainStart + 1 >= SEQUENTIAL_CHAIN_MIN_LINES
    )
  }

  /** Per-path windowed read history for the current content version, used to detect sequential paging. */
  const windowedReads = new Map<string, WindowReadRecord>()
  /** The text each path was last handed back WHOLE as, so that correction fires once per version. */
  const wholeReturned = new Map<string, string>()

  /**
   * Verify that `path` does not symlink outside the project root when guards are enabled.
   *
   * @param path - Candidate filesystem path after `resolve()`.
   * @returns An error message when unsafe, otherwise `null`.
   */
  async function checkSymlink(
    path: string,
    probe?: () => Promise<{ stdout: string }>,
  ): Promise<string | null> {
    if (!symlinkGuards) return null
    // The retry budget is failure-aware. A plain slow answer gets ONE quick retry
    // (X1 flash-m44: three paths refused in 332 ms, the same check passing a beat
    // later). A channel that is still ATTACHING gets longer: a sandbox created
    // seconds earlier answers `SandboxNotFoundError` for well over 600 ms, so the
    // fixed 2 × 300 ms budget ran out and the run's FIRST file tool was refused with
    // "probably not running anymore" 300 ms before the same tool answered
    // (xr-molecule-flash-m120 +00:29). Those errors are about a sandbox that is
    // still starting, not one that is gone, so they are retried up to ~5 s.
    let lastError: unknown
    let attempts = 0
    for (;;) {
      attempts++
      const started = Date.now()
      try {
        const result = probe
          ? await probe()
          : await backend.run(
              `readlink -f ${shellQuote(path)} 2>/dev/null || echo ${shellQuote(path)}`,
              { timeout: 5000 },
            )
        const realPath = result.stdout.trim()
        if (
          realPath &&
          realPath !== root &&
          !realPath.startsWith(root === '/' ? '/' : root + '/')
        ) {
          return OUTSIDE_WORKSPACE_ERROR
        }
        return null
      } catch (error) {
        lastError = Object.assign(error instanceof Error ? error : new Error(String(error)), {
          elapsedMs: Date.now() - started,
        })
        const backoff = sandboxStillStarting(lastError) ? SANDBOX_STARTING_BACKOFF_MS : []
        const wait = backoff[attempts - 1] ?? (attempts === 1 ? 300 : undefined)
        if (wait === undefined) break
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
    // Deny conservatively, and say what failed: "access denied" read as a forbidden path,
    // and a fixed "did not answer within 5 s" hid an error that took 332 ms.
    const err = lastError as (Error & { elapsedMs?: number }) | undefined
    const timedOut = err?.name === 'TimeoutError' || (err?.elapsedMs ?? 0) >= 4900
    if (timedOut) {
      return (
        'Unable to verify path safety: the sandbox did not answer the check within 5 s (it may be ' +
        'restarting or out of memory), so the path was refused to stay safe. Retry in a moment; if ' +
        'every file tool fails this way, the sandbox needs a restart.'
      )
    }
    if (sandboxStillStarting(err)) {
      return (
        'Unable to verify path safety: the sandbox is still starting (its command channel is not ' +
        'attached yet), so the path was refused to stay safe. Retry in a few seconds — a freshly ' +
        'created sandbox can take a moment to attach.'
      )
    }
    return (
      `Unable to verify path safety: the sandbox's command channel failed (${err?.name ?? 'Error'}: ${String(err?.message ?? err).slice(0, 160)}), ` +
      'so the path was refused to stay safe. Retry the call; if every file tool fails this way, the sandbox needs a restart.'
    )
  }

  /** Guard and old-text read share a transport when the backend offers it. */
  async function readBeforeWrite(
    path: string,
  ): Promise<{ error: string | null; content?: string | null }> {
    let content: string | null | undefined
    if (!backend.readFileForUpdate) return { error: await checkSymlink(path) }
    const probe = async (): Promise<{ stdout: string }> => {
      const result = await backend.readFileForUpdate!(path, symlinkGuards ? root : undefined)
      content = result.content
      return { stdout: result.realPath }
    }
    if (symlinkGuards) return { error: await checkSymlink(path, probe), content }
    try {
      await probe()
    } catch (_error) {
      // No safety check was requested; a failed optimization leaves the native read in charge.
    }
    return { error: null, content }
  }

  /**
   * write_file's guard, previous-text read, write and parse check in one sandbox call, when the
   * backend offers it and nothing has to run between those steps: no after-write hook (a
   * formatter rewrites the file before the check) and no redaction mask in the new text (that
   * refusal needs the previous text before anything is written).
   *
   * @param path - The resolved target path.
   * @param content - The whole new text.
   * @param maskAllowed - The call declared a redaction placeholder intentional.
   * @returns The backend's answer, or null for the guarded two-call path.
   */
  async function replaceInOneCall(
    path: string,
    content: string,
    maskAllowed: boolean,
  ): Promise<Awaited<ReturnType<NonNullable<ExecutionBackend['replaceFileAndCheck']>>>> {
    if (!backend.replaceFileAndCheck || onAfterWrite) return null
    if (doRedact && !maskAllowed && addedRedactionMask(content, '') !== null) return null
    try {
      return await backend.replaceFileAndCheck(
        path,
        content,
        parseCheckCommand(path),
        symlinkGuards ? root : undefined,
      )
    } catch (error) {
      // A channel that is still attaching ran nothing; the guarded path retries it. Any other
      // failure may have come after the write landed, and a write is never replayed.
      if (sandboxStillStarting(error)) return null
      throw error
    }
  }

  /**
   * A formatter needs its original write/hook/reread/check ordering. A change notification
   * (`onFileChange`) does not: it reports a change already on disk and is never waited on.
   */
  async function writeAndCheck(
    path: string,
    content: string,
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number
  } | null> {
    const command = parseCheckCommand(path)
    if (!onAfterWrite && command && backend.writeFileAndCheck) {
      const result = await backend.writeFileAndCheck(path, content, command)
      if (result !== null) return result
    }
    await backend.writeFile(path, content)
    return null
  }

  /**
   * Strip control characters and optionally redact secrets from tool output.
   *
   * @param s - Raw stdout/stderr or file contents to sanitize.
   * @returns A sanitized string safe to return to the model or UI.
   */
  function sanitizeOutput(s: string): string {
    let result = stripControlChars(s)
    if (doRedact) result = redactSecrets(result)
    return result
  }

  /**
   * Build a finished command's causes before either output cut, using the same request scope
   * and redaction for foreground, quick detached completions and completed waits.
   *
   * @param output - The command's whole diagnostic output.
   * @param run - The original invocation and log path, when known.
   * @returns A sanitized recap, or null when no recap is needed.
   */
  async function finishedFailureCauses(
    output: string,
    run?: { command: string; cwd: string; log?: string },
  ): Promise<string | null> {
    const excluded = excludedTestTitles?.() ?? []
    let note = failureCausesNote(output, excluded, run)
    if (note === null) return null
    let env: readonly RunEnvSetting[] = []
    if (run && requiredSuiteEnv) {
      try {
        env = (await requiredSuiteEnv(run.command, run.cwd)) ?? []
      } catch (_error) {
        // Request context is optional; an unreadable context leaves the original invocation.
      }
    }
    if (run && env.length > 0) note = failureCausesNote(output, excluded, { ...run, env })
    return note === null ? null : sanitizeOutput(note)
  }

  /**
   * Keep a bounded failure recap whole when execution advice shares its result.
   *
   * @param notes - The result's notes, in their original order.
   * @param causes - The failure recap, when present among the notes.
   * @returns The note fields, separating execution advice if combining it would cut a re-run.
   */
  function finishedNotes(
    notes: readonly (string | null | undefined)[],
    causes: string | null,
  ): { note?: string; executionNote?: string } {
    const present = notes.filter((note): note is string => Boolean(note))
    if (present.length === 0) return {}
    const note = present.join(' ')
    return causes !== null && note.length > TOOL_RESULT_CHARS
      ? { note: causes, executionNote: present.filter((part) => part !== causes).join(' ') }
      : { note }
  }

  /**
   * Sanitize FILE CONTENT for return to the model. Unlike {@link sanitizeOutput},
   * this uses the code-safe redactor for ordinary source files — the name-keyed
   * JSON passes destroy legitimate code, and the agent writes back what it reads,
   * so an over-redacted read corrupts the user's project on the next write. Env
   * files still get the full env-dump treatment, since that is where the shape
   * those passes detect actually indicates a credential.
   *
   * @param s - Raw file contents.
   * @param path - The file's path, used to decide the redaction grade.
   * @returns Content safe to return to the model, with code preserved verbatim.
   */
  function sanitizeFileContent(s: string, path: string): string {
    let result = stripControlChars(s)
    if (doRedact) result = isEnvFilePath(path) ? redactSecrets(result) : redactSecretsInCode(result)
    return result
  }

  /**
   * The refusal for a write that would put the output filter's placeholder into a file.
   *
   * A placeholder may have been copied from filtered output or intentionally authored.
   * Ask the caller to recover the source value or explicitly declare intentional use;
   * the guard cannot infer the literal's origin from its bytes.
   *
   * @param path - The file the write targets.
   * @param mask - The added mask, exactly as the content writes it.
   * @returns The error message shown to the model.
   */
  function redactionMaskError(path: string, mask: string): string {
    return (
      `Refused: the new content adds ${mask}, which may be the tool output filter's placeholder ` +
      `rather than the original value. Use read_file (${path} itself, or the source of the value) ` +
      'to recover the original. If the application intentionally defines this redaction literal, ' +
      'retry with intentional_redaction_placeholder: true.'
    )
  }

  // ── Binary reads ───────────────────────────────────────────────

  /** Extensions whose files are never text: a `read_file` on one is refused by name. */
  const BINARY_FILE_EXTENSIONS = new Set([
    'avif',
    'gif',
    'gz',
    'ico',
    'jpeg',
    'jpg',
    'otf',
    'pdf',
    'png',
    'tgz',
    'ttf',
    'wasm',
    'webp',
    'woff',
    'woff2',
    'zip',
  ])
  /** How many chars of a read are inspected for binary markers. */
  const BINARY_SAMPLE_CHARS = 512
  /**
   * A replacement character (a byte UTF-8 could not decode) marks binary only in
   * bulk: one literal U+FFFD in a source string is ordinary text.
   */
  const BINARY_MIN_REPLACEMENTS = 8
  const BINARY_REPLACEMENT_DENSITY = 0.05

  /**
   * The kind of a BINARY file, or `null` for text.
   *
   * `read_file` asks the backend for a string, so a PNG comes back as UTF-8
   * replacement characters and used to be handed to the model whole — 21,191
   * chars of unreadable bytes it cannot look at, ~12k tokens per read, asked for
   * twice in one run. A known binary extension is
   * refused by name; a file without one is caught from the bytes themselves, by
   * a NUL byte or by the density of replacement characters in its first
   * {@link BINARY_SAMPLE_CHARS} chars.
   *
   * @param path - The already-resolved path.
   * @param content - The content the backend decoded as UTF-8.
   * @returns The binary kind to name (e.g. `png`, `binary data`), or `null` for text.
   */
  function binaryFileKind(path: string, content: string): string | null {
    const ext = posix.extname(path).slice(1).toLowerCase()
    if (BINARY_FILE_EXTENSIONS.has(ext)) return ext
    const sample = content.slice(0, BINARY_SAMPLE_CHARS)
    if (sample.includes('\u0000')) return 'binary data'
    let replacements = 0
    for (const char of sample) if (char === '\uFFFD') replacements += 1
    return replacements >= BINARY_MIN_REPLACEMENTS &&
      replacements / sample.length >= BINARY_REPLACEMENT_DENSITY
      ? 'binary data'
      : null
  }

  // ── Empty-read verification ────────────────────────────────────

  /**
   * The file's size in bytes as the backend's own shell reports it, or `null`
   * when that could not be established (the probe failed, timed out, or printed
   * something unparseable).
   *
   * `null` means "I could not look" and is deliberately DISTINCT from `0` ("I
   * looked and the file is empty") — conflating the two is the very failure this
   * probe exists to prevent. The last integer in stdout is taken rather than the
   * whole string, so a consumer that wraps commands in environment sourcing
   * cannot break the parse with stray output.
   *
   * @param path - The already-resolved, symlink-checked path.
   * @returns The byte count, or null when it could not be determined.
   */
  async function probeFileSize(path: string): Promise<number | null> {
    try {
      const result = await backend.run(`wc -c < ${shellQuote(path)}`, { timeout: 10_000 })
      if (result.exitCode !== 0) return null
      const match = /(\d+)\s*$/.exec(result.stdout)
      if (!match) return null
      const bytes = Number.parseInt(match[1], 10)
      return Number.isFinite(bytes) ? bytes : null
    } catch (_error) {
      // The probe is the cross-check for an ALREADY-suspect read; if it cannot
      // run we must report "unverified", never "empty" — returning 0 here would
      // reintroduce exactly the conflation this function exists to remove.
      return null
    }
  }

  /**
   * Decide what an EMPTY string from `backend.readFile` actually means.
   *
   * A backend read can come back empty without throwing: a sandbox exec whose
   * output stream ends early still reports the process's own exit code, an HTTP
   * file read can return a 200 with no body, and a concurrent writer can be
   * observed mid-truncate. Observed in production on 2026-09-16 (X0 rehearsal
   * 84): several `read_file` calls on two real components returned no content
   * while an exec shell showed both files present at 3,617 and 25,746 bytes; a
   * later read of the same paths succeeded, so the failure was transient.
   *
   * Returning `{ content: '' }` for that is indistinguishable from a successful
   * read of an empty file — and a model that believes a file is empty writes it
   * from scratch, destroying work it never saw. So an empty read is verified
   * against the file's real size before it is reported as content: genuinely
   * empty is returned as empty and SAID so; non-empty is retried once and then
   * reported as a FAILED read; unverifiable is also a failure, never an empty
   * file.
   *
   * @param path - The already-resolved, symlink-checked path.
   * @param tool - The calling tool's name, for the error message.
   * @returns The file's real content (possibly empty, with a note), or an error.
   */
  async function classifyEmptyRead(
    path: string,
    tool: string,
  ): Promise<{ content: string; note?: string } | { error: string }> {
    const bytes = await probeFileSize(path)
    if (bytes === 0) {
      return {
        content: '',
        note: `${path} exists and is EMPTY (0 bytes) — that is the file's real content, not a failed read.`,
      }
    }
    if (bytes === null) {
      return {
        error:
          `${tool} obtained NO CONTENT for ${path}, and could not confirm the file's size ` +
          `(the \`wc -c ${path}\` probe failed), so this may be a FAILED read rather than an ` +
          `empty file. Do NOT write or edit ${path} from memory or from the plan — that would ` +
          `overwrite a file you have never seen. Call read_file again, or run \`cat ${path}\` ` +
          `with exec_command, and only proceed once you actually have its contents.`,
      }
    }
    // Non-empty on disk: the read failed, and the observed failure is transient —
    // so retry it once here rather than spending an executor turn on it.
    try {
      const retry = await backend.readFile(path)
      if (typeof retry === 'string' && retry !== '') {
        return {
          content: retry,
          note: `The first read of ${path} returned nothing; this content came from an immediate retry.`,
        }
      }
    } catch (_error) {
      // The retry's own failure adds nothing to the message below — the size
      // probe is the authoritative fact, and it already said the file has bytes.
    }
    return {
      error:
        `${tool} obtained NO CONTENT for ${path}, but the file is ${bytes} bytes on disk — the ` +
        `read FAILED, this is not an empty file (a retry returned nothing either). Do NOT write ` +
        `or edit ${path} from memory or from the plan — that would overwrite a file you have ` +
        `never seen. Call read_file again, or run \`cat ${path}\` with exec_command, and only ` +
        `proceed once you actually have its contents.`,
    }
  }

  // ── Diff computation ───────────────────────────────────────────

  /**
   * Compute a lightweight diff summary for telemetry and UI badges.
   *
   * The counts are a real line diff ({@link diffLineCount}), not the change in
   * line count: replacing one line with another leaves the file the same
   * length, and a length delta reported that edit as `0/0` — reading to the
   * model as "your write changed nothing" (a one-line rewrite of `ArticlePreview.tsx`).
   * A write that leaves the content
   * identical is `unchanged` rather than a `modified` with `0/0`, so the two
   * are distinguishable.
   *
   * @param oldContent - Previous file contents, or `null` when creating a file.
   * @param newContent - Replacement file contents after a write/edit.
   * @returns Counts describing whether the file was created, modified or left unchanged.
   */
  function computeDiff(
    oldContent: string | null,
    newContent: string,
  ): { type: 'created' | 'modified' | 'unchanged'; linesAdded: number; linesRemoved: number } {
    if (oldContent === null) {
      return { type: 'created', linesAdded: countLines(newContent), linesRemoved: 0 }
    }
    if (oldContent === newContent) {
      return { type: 'unchanged', linesAdded: 0, linesRemoved: 0 }
    }
    const { added, removed } = diffLineCount(oldContent.split('\n'), newContent.split('\n'))
    return { type: 'modified', linesAdded: added, linesRemoved: removed }
  }

  // ── Tool implementations ───────────────────────────────────────

  /** Cached `package.json` `exports` maps per installed `@molecule/*` package root. */
  const moleculePackageExportsCache = new Map<string, Record<string, unknown> | null>()

  /**
   * Loads and caches the `exports` map from an installed `@molecule/*` package's
   * `package.json` when reading a non-index file under `dist/`, so `distNote`
   * resolves exact public subpaths (such as `@molecule/api-static-site/annotated`)
   * without guessing.
   *
   * @param distPath - Resolved file path under `node_modules/@molecule/<pkg>/dist/`.
   * @returns The parsed `exports` map, or `null` when unavailable.
   */
  async function readMoleculePackageExports(
    distPath: string,
  ): Promise<Record<string, unknown> | null> {
    const match = /^(.*node_modules\/@molecule\/[a-z0-9-]+)\/dist\/(.+)$/.exec(distPath)
    if (!match) return null
    const pkgRoot = match[1]!
    const relFile = match[2]!
    if (stripCompiledExt(relFile) === 'index') return null
    if (moleculePackageExportsCache.has(pkgRoot)) {
      return moleculePackageExportsCache.get(pkgRoot) ?? null
    }
    let parsedExports: Record<string, unknown> | null = null
    try {
      const rawPkg = await backend.readFile(`${pkgRoot}/package.json`)
      if (typeof rawPkg === 'string' && rawPkg.trim().startsWith('{')) {
        const parsed = JSON.parse(rawPkg) as { exports?: unknown }
        if (
          parsed.exports &&
          typeof parsed.exports === 'object' &&
          !Array.isArray(parsed.exports)
        ) {
          parsedExports = parsed.exports as Record<string, unknown>
        }
      }
    } catch (_error) {
      parsedExports = null
    }
    moleculePackageExportsCache.set(pkgRoot, parsedExports)
    return parsedExports
  }

  /**
   * Read ONE file with every DWIM behavior read_file offers (directory
   * listing, ENOENT parent listing, empty-read classification). Shared by the
   * single-path and batched forms of the tool.
   *
   * Symlink-checked, size-bounded, optionally windowed by line, and never more
   * than `ceiling` SERIALIZED chars at once (a window of raw text grows by its
   * own newlines once the result is JSON; see {@link serializedChars}).
   *
   * @param rawPath - The path as the model sent it.
   * @param window - Optional `offset`/`limit` in lines.
   * @param ceiling - The most this read may return, in serialized chars
   *   ({@link MAX_READ_RETURN_CHARS} when the call has the whole result to
   *   itself; a batched call passes what it has left, so the read stops short of
   *   the request-side cut instead of being cut by it). A read that comes back
   *   short carries `truncated: true`, which is how the batch tells a whole file
   *   from a window of one.
   * @returns The file content (or a window of it) or a model-readable error.
   */
  async function readOneFile(
    rawPath: unknown,
    window?: { offset?: unknown; limit?: unknown },
    ceiling?: number,
  ): Promise<unknown> {
    const maxChars = ceiling ?? MAX_READ_RETURN_CHARS
    const argErr = pathArgError(rawPath, 'read_file')
    if (argErr) return { error: argErr }
    const path = resolve(rawPath as string)
    const symlinkErr = await checkSymlink(path)
    if (symlinkErr) return { error: symlinkErr }
    const isCompiledDistFile = isNodeModulesCompiledDistPath(path)
    let distNote: string | null = null
    const noted = (r: Record<string, unknown>): Record<string, unknown> =>
      distNote ? { ...r, distNote } : r
    try {
      const content = await backend.readFile(path)
      // Carried on every successful read of a package's built output, so no dist read
      // goes out unsteered (see moleculeDistReadNote).
      distNote = moleculeDistReadNote(path, {
        packageExports: await readMoleculePackageExports(path),
      })
      // A read that produced no usable text is verified against the file's real
      // size before it can be reported as content (see classifyEmptyRead). The
      // non-string arm covers a backend whose transport handed back an empty
      // body as `undefined`; `content.length` below would otherwise raise an
      // unactionable "Cannot read properties of undefined".
      if (typeof content !== 'string' || content === '') {
        const verdict = await classifyEmptyRead(path, 'read_file')
        if ('error' in verdict) return verdict
        return noted({
          path,
          content: sanitizeFileContent(verdict.content, path),
          revision: computeContentRevision(verdict.content),
          ...(verdict.content === '' ? { empty: true } : {}),
          ...(verdict.note ? { note: verdict.note } : {}),
        })
      }
      // A binary file decoded as UTF-8 is unreadable by definition: say what it
      // is instead of returning the bytes (see binaryFileKind).
      const binaryKind = binaryFileKind(path, content)
      if (binaryKind) {
        // The read already happened, so the decoded length is the fallback size;
        // `wc -c` gives the file's real byte count when the backend can run it.
        const bytes = (await probeFileSize(path)) ?? content.length
        return {
          error:
            `${path} is a binary file (${binaryKind}, ${Math.max(1, Math.round(bytes / 1024))} KB). ` +
            `read_file returns text only: to look at a page use screenshot_preview; to inspect an ` +
            `image you produced, measure it in a script and print the numbers (its size, pixel counts).`,
        }
      }
      if (content.length > MAX_READ_SIZE)
        return {
          error: `File too large (${Math.round(content.length / 1024)}KB). Maximum is ${MAX_READ_SIZE / 1024 / 1024}MB.`,
        }
      // A LARGE HTML document comes back as its OUTLINE, not its text, when the
      // host asks for that (a plan-mode turn: see `outlineLargeHtml`). An
      // outline is not a truncation: the note names the exact offset/limit that
      // returns the whole document, and any line range works.
      if (
        !sliceLines(content, window) &&
        content.length > MAX_HTML_INLINE_CHARS &&
        outlineLargeHtml?.()
      ) {
        const outline = htmlOutline(content, path)
        if (outline) {
          const totalLines = content.split('\n').length
          return noted({
            path,
            // Same redaction every other read goes through: an outline is made of
            // the document's own lines, and a meta tag can carry a key.
            content: sanitizeFileContent(outline, path),
            revision: computeContentRevision(content),
            outline: true,
            bytes: content.length,
            totalLines,
            note:
              `Outlined, not returned whole: a ${Math.round(content.length / 1024)} KB HTML document is ` +
              `its tags plus a lot of plumbing, and the tags are what matter. ` +
              `The whole file is ONE call (read_file {path, offset: 1, limit: ${totalLines}}), ` +
              `and any line range works the same way.` +
              // The IDE's own preview scripts are in this document but are not the
              // app's behaviour, and an executor that reads them pays 60 KB for
              // something it must never edit. Named only when present.
              (/<!--\s*mol:[a-z0-9-]+-(?:bridge|shim)/.test(content)
                ? ' The `mol:*-bridge` scripts the IDE injects belong to the platform, not to the app: leave them as they are.'
                : ''),
          })
        }
      }
      // No window asked for and the file is bigger than one call should hand
      // back: return its first window, sized to the ceiling, and say so. The
      // model can read on with offset/limit; it cannot un-send 300k tokens.
      const effectiveWindow =
        !sliceLines(content, window) && serializedChars(content) > maxChars
          ? { offset: 1, limit: linesWithinSerialized(content, maxChars) }
          : window
      // Respect explicit narrow targeted windows instead of expanding them into a full-file dump.
      // Auto-expand a small project file only when repeated sequential paging is detected on the same
      // unchanged content (and at most once per version of the file). Never auto-expand compiled
      // node_modules dist files into full dumps.
      const small = sliceLines(content, window)
      const sentWhole = wholeReturned.get(path) === content
      let sequentialPaging = false
      if (small?.truncated && !isCompiledDistFile) {
        const currentSpan: WindowSpan = {
          offset: small.offset,
          end: small.offset + small.lines - 1,
          lines: small.lines,
        }
        const prior = windowedReads.get(path)
        const priorWindows = prior && prior.content === content ? prior.windows : []
        sequentialPaging = isRepeatedSequentialPaging(priorWindows, currentSpan)
        windowedReads.set(path, {
          content,
          windows: [...priorWindows, currentSpan],
        })
      }
      if (
        !isCompiledDistFile &&
        small?.truncated &&
        sequentialPaging &&
        !sentWhole &&
        serializedChars(content) <= Math.min(SMALL_FILE_WHOLE_CHARS, maxChars)
      ) {
        wholeReturned.set(path, content)
        windowedReads.delete(path)
        return noted({
          path,
          content: sanitizeFileContent(content, path),
          revision: computeContentRevision(content),
          offset: 1,
          lines: small.totalLines,
          totalLines: small.totalLines,
          note: `The whole file is returned (${Math.round(content.length / 1024)} KB, ${small.totalLines} lines): a file this small fits in one call, so it is not paged.`,
        })
      }
      const windowed = sliceLines(content, effectiveWindow)
      if (windowed) {
        if (!windowed.truncated) {
          wholeReturned.set(path, content)
          windowedReads.delete(path)
        }
        return noted({
          path,
          content: sanitizeFileContent(windowed.text, path),
          revision: computeContentRevision(content),
          offset: windowed.offset,
          lines: windowed.lines,
          totalLines: windowed.totalLines,
          // What the model has is PART of the file. Named on the result, not only
          // in the note: a batched read keeps whole files and lists the rest, and
          // this is how it tells the two apart (see the `paths` branch).
          ...(windowed.truncated ? { truncated: true } : {}),
          // For ordinary project files, say when the whole file fits in one call;
          // for compiled node_modules dist files, never recommend rereading the whole
          // compiled artifact (which contradicts distNote) and keep follow-up reads targeted.
          ...(windowed.truncated
            ? {
                note: sentWhole
                  ? `Lines ${windowed.offset}-${windowed.offset + windowed.lines - 1} of ${windowed.totalLines}; ` +
                    'the whole file, unchanged, was returned earlier in this conversation.'
                  : !isCompiledDistFile && serializedChars(content) <= MAX_READ_RETURN_CHARS
                    ? `Lines ${windowed.offset}-${windowed.offset + windowed.lines - 1} of ` +
                      `${windowed.totalLines}. The whole file is ${Math.round(content.length / 1024)} KB ` +
                      `and fits in ONE call; read it again with no offset/limit instead of paging.`
                    : `Lines ${windowed.offset}-${windowed.offset + windowed.lines - 1} of ` +
                      `${windowed.totalLines}. Next window: offset ${windowed.offset + windowed.lines}, ` +
                      `limit ${windowed.lines}.`,
              }
            : {}),
        })
      }
      wholeReturned.set(path, content)
      windowedReads.delete(path)
      return noted({
        path,
        content: sanitizeFileContent(content, path),
        revision: computeContentRevision(content),
      })
    } catch (e: unknown) {
      // Backends (e.g. the docker provider's `cat`) already prefix "Failed to read <path>: ";
      // strip it so the wrap below doesn't stutter ("Failed to read X: Failed to read X: …").
      const rawMessage = (e as Error).message
      const prefix = `Failed to read ${path}: `
      const message = rawMessage.startsWith(prefix) ? rawMessage.slice(prefix.length) : rawMessage
      // A weak model often read_file's a directory (handlers/, migrations/). Rather than
      // erroring and costing it a retry loop, return the directory's listing with a note
      // so it read_file's a specific entry next.
      if (directoryReadHint(message, path)) {
        try {
          const entries = await backend.readDir(path)
          return {
            path,
            isDirectory: true,
            note: `${path} is a directory, not a file: returning its contents. read_file a specific entry inside it to see that file's content.`,
            entries: entries.map((entry) => ({ name: entry.name, type: entry.type })),
          }
        } catch (_dirErr) {
          // readDir also failed: fall through to the steer-to-list_files hint below.
        }
      }
      // ENOENT DWIM: return ground truth in the SAME result (what the parent directory
      // actually contains) so the next read uses a real name instead of another guess.
      // A package's docs are one tool call away wherever node_modules happens to live.
      const moleculePkg = /node_modules\/(@molecule\/[^/]+)\//.exec(path)?.[1]
      // Docker's `cat` says "No such file or directory"; E2B's SDK says "path '…' does not
      // exist".
      const notFound = /No such file or directory|does not exist|ENOENT/i.test(message)
      if (moleculePkg && notFound) {
        const distImport = resolveMoleculeDistImport(path, await readMoleculePackageExports(path))
        if (distImport && distImport.isSubpath) {
          return {
            error: distImport.verifiedByExports
              ? `No such file: ${path}. Read ${distImport.importPath}'s documentation with read_molecule_doc("${distImport.importPath}") instead of looking for it in node_modules.`
              : `No such file: ${path}. Read ${distImport.importPath}'s documentation with read_molecule_doc("${distImport.importPath}") (or read_molecule_doc("${moleculePkg}") for the root package) instead of looking for it in node_modules.`,
          }
        }
        return {
          error: `No such file: ${path}. Read ${moleculePkg}'s documentation with read_molecule_doc("${moleculePkg}") instead of looking for it in node_modules.`,
        }
      }
      if (notFound) {
        const parent = path.replace(/\/[^/]*$/, '') || '/'
        let listing: string
        try {
          const entries = await backend.readDir(parent)
          const names = entries
            .slice(0, 40)
            .map((entry) => entry.name + (entry.type === 'directory' ? '/' : ''))
          listing = names.length
            ? `The directory ${parent} exists and contains: ${names.join(', ')}${entries.length > 40 ? ', …' : ''}.`
            : `The directory ${parent} exists but is EMPTY.`
        } catch (_parentErr) {
          // Parent listing failed too: most usefully because it doesn't exist either.
          listing = `The directory ${parent} does not exist either.`
        }
        return {
          error: `No such file: ${path}. ${listing} Read one of the real entries (or use find_files); do not guess paths.`,
        }
      }
      return { error: directoryReadHint(message, path) ?? `Failed to read ${path}: ${message}` }
    }
  }

  /**
   * A `list_files` result, bounded when the directory is a package catalog or when the whole
   * listing would not fit one tool result ({@link TOOL_RESULT_CHARS} — molecule-dev's cap on a
   * tool result's text, which cuts a longer one through its MIDDLE). A normal app directory whose
   * listing fits comes back exactly as it always has.
   *
   * @param path - The resolved directory path.
   * @param entries - Everything the backend listed.
   * @returns The listing, or its count plus the first {@link LIST_FILES_HEAD_ENTRIES} names and a note.
   */
  function listFilesResult(
    path: string,
    entries: Array<{ name: string; type: 'file' | 'directory' }>,
  ): Record<string, unknown> {
    const listing = {
      path,
      entries: entries.map((entry) => ({ name: entry.name, type: entry.type })),
    }
    const catalog = packageCatalog(path)
    if (!catalog && JSON.stringify(listing).length <= TOOL_RESULT_CHARS) return listing
    const head = listing.entries.slice(0, LIST_FILES_HEAD_ENTRIES)
    const cut = head.length < entries.length
    const note =
      catalog === 'molecule'
        ? `${entries.length} @molecule packages are installed here` +
          (cut ? `; this listing is cut to ${head.length} names` : '') +
          `. ${MOLECULE_CATALOG_POINTER}.`
        : catalog === 'packages'
          ? `This node_modules holds ${entries.length} entries` +
            (cut ? `; this listing is cut to ${head.length} names` : '') +
            `. ${MOLECULE_CATALOG_POINTER}.`
          : `This directory holds ${entries.length} entries` +
            (cut ? `; this listing is cut to ${head.length}` : '') +
            '. Narrow it with find_files (by path pattern) or search_files (by content), or list a subdirectory.'
    return { path, count: entries.length, entries: head, note }
  }

  const toolImpls: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    async list_files(input) {
      const path = resolve((input.path as string) || '')
      const symlinkErr = await checkSymlink(path)
      if (symlinkErr) return { error: symlinkErr }
      try {
        const entries = await backend.readDir(path)
        return listFilesResult(path, entries)
      } catch (e: unknown) {
        const message = (e as Error).message
        // Same ground-truth answer as read_file's miss: a guessed path gets the parent's
        // real contents back, so the next call names something that exists.
        if (/No such file or directory|cannot access|does not exist|ENOENT/i.test(message)) {
          const parent = path.replace(/\/[^/]*$/, '') || '/'
          try {
            const siblings = await backend.readDir(parent)
            return {
              error: `No such directory: ${path}. ${parent} contains: ${
                siblings
                  .slice(0, 40)
                  .map((s) => s.name + (s.type === 'directory' ? '/' : ''))
                  .join(', ') || '(nothing)'
              }${siblings.length > 40 ? ', …' : ''}.`,
            }
          } catch (_parentErr) {
            // The parent is missing too; the plain message below says so.
            return { error: `No such directory: ${path} (and ${parent} does not exist either).` }
          }
        }
        return { error: `Failed to list ${path}: ${message}` }
      }
    },

    async read_file(input) {
      const emptyErr = emptyCallError(input, 'read_file')
      if (emptyErr) return { error: emptyErr }
      // Several paths in ONE call. The executor issues one tool call per model
      // round-trip 89% of the time (X0: 464 assistant messages, 515 tool calls,
      // a ~10s mean gap), so a turn's wall clock IS its round-trip count — and
      // the largest single block measured was a systematic scaffold survey:
      // 121 sequential read_file calls, 108 of them in the first ten minutes,
      // across 93 distinct files. The same reads batched cost the same tokens
      // and a tenth of the latency.
      if (Array.isArray(input.paths)) {
        const requested = (input.paths as unknown[]).map((p) => String(p ?? '')).filter(Boolean)
        if (requested.length === 0) {
          return {
            error:
              'read_file got an empty "paths" array. Pass "path" for one file, or "paths" with at ' +
              'least one path for several.',
          }
        }
        const files: unknown[] = []
        // The paths this call does NOT return, in request order, each with the
        // reason it is missing. Never a partial file in their place: a batch
        // that broke off mid-file is what MAX_READ_CALL_CHARS exists to stop —
        // the request side cuts a longer block through its middle, between two
        // `"content"` values, so whole files vanish and the note says only
        // "N characters cut here" (X0 flash-m81).
        const notReturned: Array<{ path: string; reason: 'budget' | 'count' }> = []
        const explicitWindow = input.offset !== undefined || input.limit !== undefined
        // Every entry names its file the way a returned entry does — resolved —
        // so a path out of this list can go straight back into the next call.
        const missing = (requestedPath: string, reason: 'budget' | 'count'): void => {
          notReturned.push({ path: resolve(requestedPath), reason })
        }
        for (const [index, requestedPath] of requested.entries()) {
          if (index >= MAX_BATCH_READ_FILES) {
            missing(requestedPath, 'count')
            continue
          }
          // What this file's read may still carry: the call's ceiling less the
          // envelope, which has to hold the note and one entry per missing path.
          const room =
            MAX_READ_CALL_CHARS - JSON.stringify(files).length - READ_RESULT_ENVELOPE_CHARS
          if (room <= 0) {
            missing(requestedPath, 'budget')
            continue
          }
          const one = (await readOneFile(requestedPath, input, room)) as {
            content?: unknown
            truncated?: boolean
          }
          // A window is not a batch entry. It is returned only when the caller
          // asked for a window, or when the FIRST file alone is bigger than the
          // whole call — then a window with its own offset/limit note is the only
          // answer available, and everything after it is listed anyway.
          if (one.truncated === true && !explicitWindow && files.length > 0) {
            missing(requestedPath, 'budget')
            continue
          }
          files.push(one)
        }
        const entryError = (reason: 'budget' | 'count'): string =>
          reason === 'count'
            ? `not returned: one read_file call returns at most ${MAX_BATCH_READ_FILES} files. Read this file in its own read_file call.`
            : `not returned: this call goes in order and has reached the ${Math.round(MAX_READ_CALL_CHARS / 1024)} KB one read_file result carries. Read this file in its own read_file call.`
        const build = (returned: unknown[]): Record<string, unknown> => {
          let returnedChars = 0
          let windowed = 0
          for (const f of returned) {
            const entry = f as { content?: unknown; truncated?: boolean }
            if (typeof entry.content === 'string') returnedChars += entry.content.length
            if (entry.truncated === true) windowed++
          }
          const size =
            `${Math.round(returnedChars / 1024)} KB of the ` +
            `${Math.round(MAX_READ_CALL_CHARS / 1024)} KB one read_file result carries`
          return {
            files: [
              ...returned,
              ...notReturned.map(({ path, reason }) => ({ path, error: entryError(reason) })),
            ],
            ...(notReturned.length
              ? {
                  note:
                    (windowed > 0
                      ? `Returned ${returned.length} of ${requested.length} files (${size}); the ` +
                        `${windowed} marked truncated is a first window — its own note names the next one. `
                      : `Returned whole: ${returned.length} of ${requested.length} files (${size}). `) +
                    'Not returned — read these next, in this order, in further read_file calls: ' +
                    `${notReturned.map((n) => n.path).join(', ')}.`,
                }
              : {}),
          }
        }
        let result = build(files)
        // The envelope is measured, not estimated: if the note and the entries for
        // the missing paths take more than their share, whole files — from the end
        // — move to the missing list until the result fits.
        while (
          notReturned.length > 0 &&
          files.length > 0 &&
          JSON.stringify(result).length > MAX_READ_CALL_CHARS
        ) {
          const last = files.pop() as { path?: unknown }
          notReturned.unshift({ path: String(last?.path ?? ''), reason: 'budget' })
          result = build(files)
        }
        return result
      }
      return readOneFile(input.path, input)
    },

    async write_file(input) {
      const emptyErr = emptyCallError(input, 'write_file')
      if (emptyErr) return { error: emptyErr }
      const argErr = pathArgError(input.path, 'write_file')
      if (argErr) return { error: argErr }
      const path = await resolveWrite(input.path as string)
      const content = input.content as string
      if (content.length > MAX_WRITE_SIZE)
        return {
          error: `Content too large (${Math.round(content.length / 1024)}KB). Maximum is ${MAX_WRITE_SIZE / 1024 / 1024}MB.`,
        }
      const maskAllowed = input.intentional_redaction_placeholder === true
      let oneCall: Awaited<ReturnType<typeof replaceInOneCall>>
      try {
        oneCall = await replaceInOneCall(path, content, maskAllowed)
      } catch (e: unknown) {
        return { error: `Failed to write ${path}: ${(e as Error).message}` }
      }
      if (oneCall?.refused) return { error: OUTSIDE_WORKSPACE_ERROR }
      const before = oneCall ? { error: null } : await readBeforeWrite(path)
      if (before.error) return { error: before.error }
      try {
        let oldContent: string | null = null
        if (oneCall) oldContent = oneCall.oldContent
        else
          try {
            oldContent =
              'content' in before && before.content !== undefined
                ? before.content
                : await backend.readFile(path)
          } catch (_error) {
            /* file doesn't exist yet — oldContent stays null */
          }
        // A mask the output filter produced is not a value: refuse writing a NEW one into the
        // project, while allowing a file that already carries one to be rewritten unchanged.
        // (The one-call form is taken only for text that carries no mask at all.)
        if (!oneCall && doRedact && !maskAllowed) {
          const mask = addedRedactionMask(content, oldContent ?? '')
          if (mask !== null) return { error: redactionMaskError(path, mask) }
        }

        // The one-call form has already written: the diff is reported as soon as it is known.
        if (onFileDiff) onFileDiff({ path, oldContent, newContent: content })

        const checked = oneCall ? oneCall.check : await writeAndCheck(path, content)
        // The after-write hook (a formatter) is best-effort on top of a
        // successful write; its failure must not fail the write.
        if (onAfterWrite) await onAfterWrite(path).catch((_error) => {})

        // The text on disk is the text just written unless an after-write hook (a formatter)
        // may have rewritten it. Without one, the re-read is a whole sandbox round trip per
        // write that can only return what is already in hand — measured in the write path's
        // own timings (x0 fast-file-writes: four sandbox calls per write, one of them this
        // re-read, and the excerpt it feeds is identical either way).
        const finalContent = onAfterWrite
          ? // A failed re-read falls back to what was just written.
            await backend.readFile(path).catch((_error) => content)
          : content
        const diff = computeDiff(oldContent, finalContent)

        if (onFileChange) onFileChange({ type: oldContent === null ? 'created' : 'modified', path })

        // The line count, content revision identity, and either the numbered small
        // file or (for a large file rewritten by onAfterWrite) the exact post-format
        // diff excerpt so subsequent edits never drift against sorted imports or
        // wrapped calls.
        const formatted = finalContent !== content
        const echo = renderSmallFile(finalContent)
        const postFormatExcerpt =
          echo === null && formatted
            ? renderEditExcerpt(
                finalContent,
                expandDeclarationSpans(finalContent, diffChangeSpans(content, finalContent)),
              )
            : ''
        const excerptText = echo !== null ? echo : postFormatExcerpt || null
        return {
          path,
          ok: true,
          diff,
          totalLines: countLines(finalContent),
          revision: computeContentRevision(finalContent),
          ...(formatted ? { formatted: true } : {}),
          ...(excerptText !== null ? { excerpt: sanitizeFileContent(excerptText, path) } : {}),
          ...(await syntaxErrorAfterWrite(path, checked)),
        }
      } catch (e: unknown) {
        return { error: `Failed to write ${path}: ${(e as Error).message}` }
      }
    },

    async edit_file(input) {
      const emptyErr = emptyCallError(input, 'edit_file')
      if (emptyErr) return { error: emptyErr }
      const argErr = pathArgError(input.path, 'edit_file')
      if (argErr) return { error: argErr }
      // The batch and the single top-level pair are EXCLUSIVE forms. A call that
      // carried a nonempty batch AND either top-level string used to apply the
      // batch and silently discard the pair, so the executor believed both edits
      // landed (xr-molecule-flash-m257 +06:08). Refuse BEFORE resolving, reading or
      // writing the file: which form wins, and where the pair would sit in the
      // batch order, cannot be inferred — and merging the two would silently apply
      // an overlap the model never asked the tool to resolve.
      const hasBatch = Array.isArray(input.replacements) && input.replacements.length > 0
      const hasTopLevelEdit = hasEditReplacementField(input)
      if (hasBatch && hasTopLevelEdit) {
        // Name the edit that would have vanished (its first line) so the model
        // recognises it in the re-sent call.
        const topOld =
          typeof input.old_string === 'string'
            ? input.old_string
            : typeof input.oldString === 'string'
              ? input.oldString
              : ''
        const head = topOld ? topOld.split('\n')[0].trim().slice(0, 80) : ''
        return {
          error:
            'Nothing changed: edit_file received both edit formats' +
            (head ? ` (the top-level edit starts "${head}")` : '') +
            '. Put EVERY edit, including the top-level old_string/new_string pair, in replacements, in the intended order, or send only the top-level pair with no replacements array. Never mix the two.',
        }
      }
      const expectedRevNorm = normalizeExpectedRevision(input)
      if (!expectedRevNorm.ok) return { error: expectedRevNorm.error }
      const rawExpectedRevision = expectedRevNorm.value
      let expectedRevision: string | undefined
      if (rawExpectedRevision !== undefined) {
        if (typeof rawExpectedRevision !== 'string' || !rawExpectedRevision.trim()) {
          return { error: 'edit_file expected_revision must be a non-empty string.' }
        }
        expectedRevision = rawExpectedRevision.trim()
      }
      // Support both formats: { replacements: [...] } (batch) and { old_string, new_string }
      // (single, backwards-compatible), normalizing `oldString`, `newString`/`replacement`,
      // and `replaceAll` before touching disk and failing closed on conflicting aliases.
      let replacements:
        | Array<{
            old_string: unknown
            new_string: unknown
            replace_all?: unknown
          }>
        | undefined
      if (hasBatch) {
        const rawBatch = input.replacements as unknown[]
        replacements = []
        for (let rIndex = 0; rIndex < rawBatch.length; rIndex++) {
          const item = rawBatch[rIndex]
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            replacements.push({ old_string: undefined, new_string: undefined })
            continue
          }
          const normalized = normalizeEditReplacement(item as Record<string, unknown>, {
            label: `edit_file.replacements[${rIndex}]`,
          })
          if (!normalized.ok) return { error: normalized.error }
          replacements.push({
            old_string: normalized.old_string,
            new_string: normalized.new_string,
            ...(normalized.replace_all !== undefined
              ? { replace_all: normalized.replace_all }
              : {}),
          })
        }
      } else {
        const topNorm = normalizeEditReplacement(input)
        if (!topNorm.ok) return { error: topNorm.error }
        // Accept the single format when BOTH are strings: `typeof` (not truthy) so
        // a deletion (`new_string: ""` or `replacement: ""`) is honoured rather than
        // falling through to "No replacements provided".
        if (typeof topNorm.old_string === 'string' && typeof topNorm.new_string === 'string') {
          replacements = [
            {
              old_string: topNorm.old_string,
              new_string: topNorm.new_string,
              ...(topNorm.replace_all !== undefined ? { replace_all: topNorm.replace_all } : {}),
            },
          ]
        }
      }
      if (!replacements?.length)
        return {
          error:
            'No replacements provided. Use { replacements: [{ old_string, new_string }] } or { old_string, new_string }.',
        }
      const path = await resolveWrite(input.path as string)
      const before = await readBeforeWrite(path)
      if (before.error) return { error: before.error }
      try {
        let content = before.content ?? (await backend.readFile(path))
        // A transiently-empty read here made every old_string "not found", which
        // steers the model to re-read and then rewrite a file it never saw. Same
        // verification as read_file: empty is only believed once it is confirmed.
        if (typeof content !== 'string' || content === '') {
          const verdict = await classifyEmptyRead(path, 'edit_file')
          if ('error' in verdict) return verdict
          content = verdict.content
        }
        const oldContent = content
        const diskRevision = computeContentRevision(oldContent)
        const diskLines = oldContent.split('\n')

        // Strictly reject stale edits when the caller supplies expected_revision and
        // disk contents have mutated concurrently (formatter or sibling edit).
        if (expectedRevision !== undefined && expectedRevision !== diskRevision) {
          const firstOld =
            typeof replacements[0]?.old_string === 'string' ? replacements[0].old_string : ''
          const staleImport = firstOld ? findImportBlockNeighborhood(oldContent, firstOld) : null
          const staleFormatted =
            !staleImport && firstOld ? findFormattedMatchNeighborhood(oldContent, firstOld) : null
          const staleNeighborhood = staleImport ?? staleFormatted
          const actualSnippet = staleNeighborhood?.snippet
            ? sanitizeFileContent(staleNeighborhood.snippet, path)
            : undefined
          const actualLineRange = staleNeighborhood?.lineRange
          const staleFailure: EditReplacementFailure = {
            replacementIndex: 0,
            reason: 'stale_revision',
            message:
              `Stale edit rejected for ${path}: expected revision ${expectedRevision}, ` +
              `but disk is at revision ${diskRevision}. Nothing was written; retry against the latest file content.`,
            ...(actualLineRange ? { actualLineRange } : {}),
            ...(actualSnippet ? { actualSnippet } : {}),
          }
          return {
            error:
              staleFailure.message +
              (actualSnippet ? `\nCurrent file content near your target:\n${actualSnippet}` : ''),
            code: 'STALE_REVISION',
            path,
            revision: diskRevision,
            expectedRevision,
            actualRevision: diskRevision,
            replacementIndex: 0,
            reason: 'stale_revision' as EditReplacementFailureReason,
            ...(actualLineRange ? { actualLineRange } : {}),
            ...(actualSnippet ? { actualSnippet } : {}),
            failures: [staleFailure],
          }
        }

        let alreadyApplied = 0
        // Replacements refused for changing the line break at old_string's boundary and
        // nothing else — reported by position, never applied (see below).
        const skipped: Array<{ position: number; shape: 'removed' | 'added' }> = []
        // Every replacement this batch refuses, collected rather than returned on the
        // first: a batch is atomic, so the other bad hunks are just as unreported, and
        // one-per-round-trip cost flash-m98 two full re-sends of a six-replacement
        // batch (the second bad hunk was not named until the first was fixed).
        const failures: Array<{
          index: number
          start: string
          message: string
          structured: EditReplacementFailure
        }> = []
        // Track each applied replacement step so a later failure can tell when an
        // earlier replacement in the same batch altered or overlapped its target.
        const appliedSteps: Array<{ replacementIndex: number; before: string; after: string }> = []
        /** How a failure names the replacement it is about: the head of its old_string. */
        const startOf = (text: string): string => text.split('\n')[0].trim().slice(0, 80)
        // Where each applied replacement landed, in the coordinates of the
        // latest content — rendered into the result so the model sees the edit.
        let spans: CharSpan[] = []

        const pushFailure = (
          zeroBasedIndex: number,
          start: string,
          message: string,
          details: Omit<EditReplacementFailure, 'replacementIndex' | 'message'>,
        ): void => {
          failures.push({
            index: zeroBasedIndex + 1,
            start,
            message,
            structured: {
              replacementIndex: zeroBasedIndex,
              message,
              ...details,
            },
          })
        }

        // A replacement whose ONLY effect is the line break at old_string's boundary:
        // `new_string` is `old_string` minus its trailing newline (applying it runs the
        // line after it onto the last line) or `old_string` plus one (applying it moves
        // the rest of that line down).
        const boundaryOnly = (oldText: string, newText: string): 'removed' | 'added' | null => {
          const oldBody = oldText.replace(/\r?\n$/, '')
          // `newText !== ''` keeps a deletion out of this: `old_string: "\n"` -> `""` is a
          // real request to remove a blank line, and the notes below already cover it.
          if (newText !== '' && oldBody !== oldText && newText === oldBody) return 'removed'
          if (!oldText.endsWith('\n') && newText === `${oldText}\n`) return 'added'
          return null
        }

        const occurrenceLinesIn = (text: string, needle: string): number[] => {
          const found: number[] = []
          for (
            let at = text.indexOf(needle);
            at >= 0 && found.length < 10;
            at = text.indexOf(needle, at + 1)
          ) {
            found.push(text.slice(0, at).split('\n').length)
          }
          return found
        }

        for (const [
          index,
          { old_string: oldString, new_string: newString, replace_all: replaceAll },
        ] of replacements.entries()) {
          // Validate each replacement is well-formed BEFORE touching content.
          if (typeof oldString !== 'string' || oldString === '' || typeof newString !== 'string') {
            const msg = `each replacement needs a non-empty string old_string and a string new_string (got old_string: ${oldString === '' ? 'empty' : typeof oldString}, new_string: ${typeof newString}). To delete text, pass new_string: "".`
            pushFailure(index, typeof oldString === 'string' ? startOf(oldString) : '', msg, {
              reason: 'invalid_replacement',
            })
            continue
          }
          // Same guard as write_file, judged per replacement against its own old_string: an
          // edit that carries an existing mask through is fine, one that ADDS a mask is refused.
          if (doRedact && input.intentional_redaction_placeholder !== true) {
            const mask = addedRedactionMask(newString, oldString)
            if (mask !== null) {
              const msg = redactionMaskError(path, mask)
              pushFailure(index, startOf(oldString), msg, {
                reason: 'redaction_blocked',
              })
              continue
            }
          }
          const count = content.split(oldString).length - 1
          // The edit is ALREADY in the file: old_string is gone and a distinctive
          // new_string is there exactly once.
          if (
            count === 0 &&
            newString !== oldString &&
            newString.trim().length >= 20 &&
            content.split(newString).length - 1 === 1
          ) {
            alreadyApplied++
            continue
          }
          if (count === 0) {
            if (oldString.includes('\\n')) {
              const msg = `old_string not found in ${path} (hint: old_string contains literal "\\n": use actual newlines in JSON strings, not escaped \\n)`
              pushFailure(index, startOf(oldString), msg, {
                reason: 'not_found',
                matchCount: 0,
              })
              continue
            }
            // Whitespace-only mismatch on the same line count: if a UNIQUE line-run
            // matches ignoring per-line whitespace, apply it safely.
            const fuzzy = whitespaceTolerantReplace(content, oldString, newString)
            if (fuzzy !== null) {
              appliedSteps.push({ replacementIndex: index, before: content, after: fuzzy })
              spans = addChangeSpan(spans, content, fuzzy)
              content = fuzzy
              continue
            }

            // Detect when an earlier replacement in this same batch modified or overlapped
            // text that WAS present on disk (`oldContent`). Because the batch is atomic,
            // disk stays unchanged: report exact disk lines plus the earlier index.
            if (appliedSteps.length > 0 && oldContent.includes(oldString)) {
              const culprit = appliedSteps.find(
                (step) => step.before.includes(oldString) && !step.after.includes(oldString),
              )
              const culpritIdx = culprit?.replacementIndex ?? appliedSteps[0]!.replacementIndex
              const diskOccLines = occurrenceLinesIn(oldContent, oldString)
              const diskMatchEnd =
                (diskOccLines[0] ?? 1) + Math.max(0, oldString.split('\n').length - 1)
              const win = renderLineWindow(
                diskLines,
                Math.max(1, (diskOccLines[0] ?? 1) - 2),
                Math.min(diskLines.length, diskMatchEnd + 2),
              )
              const redactedSnippet = sanitizeFileContent(win.snippet, path)
              const msg =
                `old_string not found in ${path}: earlier replacement ${culpritIdx + 1} in this batch ` +
                `modified overlapping text (disk was left unchanged). Combine overlapping edits into one ` +
                `replacement or update this old_string to match the post-replacement text.\n` +
                `The file's ACTUAL content on disk:\n${redactedSnippet}`
              pushFailure(index, startOf(oldString), msg, {
                reason: 'not_found',
                matchCount: 0,
                matchLines: diskOccLines,
                actualLineRange: win.lineRange,
                actualSnippet: redactedSnippet,
                shiftedByReplacementIndex: culpritIdx,
              })
              continue
            }

            // An import block whose specifier or statement order was sorted by a formatter:
            // show the exact sorted import block from disk (`oldContent`).
            const importMatch = findImportBlockNeighborhood(oldContent, oldString)
            if (importMatch) {
              const redactedSnippet = sanitizeFileContent(importMatch.snippet, path)
              const primarySpec = importMatch.specifiers[importMatch.specifiers.length - 1]!
              const specSummary =
                importMatch.specifiers.length === 1
                  ? `from '${primarySpec}'`
                  : `for ${importMatch.specifiers.map((s) => `'${s}'`).join(', ')}`
              const msg =
                `old_string not found in ${path}: it is an import block, and the linter's import ` +
                `sort decides its order, so do not rebuild it. The file's import ${specSummary} reads:\n` +
                `${redactedSnippet}\nEdit one line of it, or add your import as a ` +
                'new line and let the linter sort it.'
              pushFailure(index, startOf(oldString), msg, {
                reason: 'not_found',
                matchCount: 0,
                matchLines: [importMatch.lineRange.start],
                actualLineRange: importMatch.lineRange,
                actualSnippet: redactedSnippet,
              })
              continue
            }

            // Formatter-wrapped multiline calls, trailing commas, or indentation/quote
            // differences: locate the exact neighborhood(s) on disk without mutating.
            const formattedMatch = findFormattedMatchNeighborhood(oldContent, oldString)
            if (formattedMatch) {
              const redactedSnippet = sanitizeFileContent(formattedMatch.snippet, path)
              const matchLines = formattedMatch.matches.map((m) => m.start)
              if (formattedMatch.kind === 'ambiguous') {
                const msg =
                  `old_string not found in ${path}: ${formattedMatch.matches.length} matches exist ` +
                  `(lines ${matchLines.join(', ')}) where whitespace/indentation differs, so it is ` +
                  `not unique enough to apply automatically. Include more surrounding context and copy ` +
                  `the exact text from the file:\n${redactedSnippet}`
                pushFailure(index, startOf(oldString), msg, {
                  reason: 'ambiguous',
                  matchCount: formattedMatch.matches.length,
                  matchLines,
                  actualLineRange: formattedMatch.lineRange,
                  actualSnippet: redactedSnippet,
                })
                continue
              }
              const only = formattedMatch.matches[0]!
              const rangeLabel =
                only.start === only.end ? `line ${only.start}` : `lines ${only.start}-${only.end}`
              const msg =
                `old_string not found in ${path}: matching code exists at ${rangeLabel} with ` +
                `different formatting or line wrapping (whitespace, line breaks, trailing commas, or quotes differ). ` +
                `The file's ACTUAL content near your target (copy the exact text from here):\n${redactedSnippet}`
              pushFailure(index, startOf(oldString), msg, {
                reason: 'not_found',
                matchCount: 0,
                matchLines,
                actualLineRange: formattedMatch.lineRange,
                actualSnippet: redactedSnippet,
              })
              continue
            }

            const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim()
            const normOld = normalize(oldString)
            if (normOld && normalize(oldContent).includes(normOld)) {
              const msg = `old_string not found in ${path}: a match exists but whitespace/indentation differs and is not unique enough to apply automatically. Re-read the file and copy the exact text (tabs vs spaces, trailing spaces, blank lines must match), or include more surrounding context.`
              pushFailure(index, startOf(oldString), msg, {
                reason: 'ambiguous',
              })
              continue
            }

            // Anchor & divergence probes run against `oldContent` (unchanged disk lines)
            // so line numbers stay accurate even when an earlier replacement in this batch
            // added or removed lines in memory.
            const showSnippet = (
              idx: number,
            ): { message: string; snippet: string; lineRange: LineRange } => {
              const win = renderLineWindow(diskLines, idx - 2, idx + 8)
              const redactedSnippet = sanitizeFileContent(win.snippet, path)
              return {
                snippet: redactedSnippet,
                lineRange: win.lineRange,
                message: `old_string not found in ${path}. The file's ACTUAL content near your target (copy the exact text from here):\n${redactedSnippet}`,
              }
            }

            const distinctiveLines = [
              ...new Set(
                oldString
                  .split('\n')
                  .map((l) => l.trim())
                  .filter((l) => l.length >= 8),
              ),
            ].sort((a, b) => b.length - a.length)
            const oldLines = oldString.split('\n')
            const visible = (l: string): string => l.replace(/ /g, '·').replace(/\t/g, '⇥')
            const showDivergence = (
              base: number,
              k: number,
            ): { message: string; snippet: string; lineRange: LineRange } => {
              const expected = oldLines[k]
              const actual = diskLines[base + k] ?? '(end of file)'
              const whitespaceOnly = expected.replace(/\s/g, '') === actual.replace(/\s/g, '')
              let col = 0
              while (col < expected.length && col < actual.length && expected[col] === actual[col])
                col++
              const howFar = whitespaceOnly
                ? ' (whitespace only: · is a space, ⇥ a tab)'
                : col > 0
                  ? ` (first character difference at column ${col + 1})`
                  : ''
              const win = renderLineWindow(diskLines, base + k - 1, base + k + 6)
              const redactedSnippet = sanitizeFileContent(win.snippet, path)
              return {
                snippet: redactedSnippet,
                lineRange: win.lineRange,
                message:
                  `old_string not found in ${path}: it matches the file through line ${base + k}, ` +
                  `then diverges at your line ${k + 1} of ${oldLines.length}${howFar}.\n` +
                  `Your old_string line ${k + 1}: ${whitespaceOnly ? visible(expected) : expected}\n` +
                  `The file's line ${base + k + 1}: ${whitespaceOnly ? visible(actual) : actual}\n` +
                  `The file's ACTUAL content near your target (copy the exact text from here):\n${redactedSnippet}`,
              }
            }

            let best: { base: number; k: number } | null = null
            let firstUniqueHit: number | null = null
            for (const anchor of distinctiveLines) {
              const hits = diskLines.reduce<number[]>((acc, l, i) => {
                if (l.includes(anchor)) acc.push(i)
                return acc
              }, [])
              if (hits.length !== 1) continue
              if (firstUniqueHit === null) firstUniqueHit = hits[0]
              const base = hits[0] - oldLines.findIndex((l) => l.trim() === anchor)
              if (base < 0) continue
              let k = 0
              while (k < oldLines.length && diskLines[base + k] === oldLines[k]) {
                k++
              }
              if (k > 0 && k < oldLines.length && (best === null || k > best.k)) best = { base, k }
            }
            if (best) {
              const div = showDivergence(best.base, best.k)
              pushFailure(index, startOf(oldString), div.message, {
                reason: 'not_found',
                matchCount: 0,
                actualLineRange: div.lineRange,
                actualSnippet: div.snippet,
              })
              continue
            }
            if (firstUniqueHit !== null) {
              const near = showSnippet(firstUniqueHit)
              pushFailure(index, startOf(oldString), near.message, {
                reason: 'not_found',
                matchCount: 0,
                actualLineRange: near.lineRange,
                actualSnippet: near.snippet,
              })
              continue
            }
            const firstLine = oldString
              .split('\n')
              .find((l) => l.trim().length > 0)
              ?.trim()
            if (firstLine) {
              const idx = diskLines.findIndex((l) => l.includes(firstLine))
              if (idx >= 0) {
                const near = showSnippet(idx)
                pushFailure(index, startOf(oldString), near.message, {
                  reason: 'not_found',
                  matchCount: 0,
                  actualLineRange: near.lineRange,
                  actualSnippet: near.snippet,
                })
                continue
              }
            }
            const anchorsPresent = distinctiveLines.some((anchor) =>
              diskLines.some((l) => l.includes(anchor)),
            )
            const fallbackMsg = !anchorsPresent
              ? `old_string not found in ${path}: NONE of its lines appear anywhere in ` +
                `that file, so this is not a whitespace problem. Either the edit was already ` +
                `applied, or this is the wrong file. read_file it and look before trying ` +
                `again; do not retry the same old_string.`
              : `old_string not found in ${path}. Parts of it ARE in the file but no single ` +
                `line is distinctive enough to locate the target. read_file the region you ` +
                `mean and copy old_string verbatim from what it returns (including ` +
                `indentation), or include more surrounding context to make it unique.`
            pushFailure(index, startOf(oldString), fallbackMsg, {
              reason: 'not_found',
              matchCount: 0,
            })
            continue
          }
          if (count > 1 && replaceAll === true) {
            const replaced = content.split(oldString).join(newString)
            appliedSteps.push({ replacementIndex: index, before: content, after: replaced })
            spans = addChangeSpan(spans, content, replaced)
            content = replaced
            continue
          }
          if (count > 1) {
            const diskCount = oldContent.split(oldString).length - 1
            const culprit =
              diskCount <= 1 && appliedSteps.length > 0
                ? appliedSteps.find(
                    (step) =>
                      step.before.split(oldString).length - 1 <= 1 &&
                      step.after.split(oldString).length - 1 > 1,
                  )
                : undefined
            const lines =
              diskCount > 1
                ? occurrenceLinesIn(oldContent, oldString)
                : occurrenceLinesIn(content, oldString)
            const occSnippets = renderOccurrenceSnippets(
              diskCount > 1 ? oldContent : content,
              lines,
              1,
            )
            const redactedSnippet = occSnippets
              ? sanitizeFileContent(occSnippets.snippet, path)
              : undefined
            const msg =
              `old_string found ${count} times in ${path} (starting at lines ${lines.join(', ')}${count > lines.length ? ', …' : ''}): ` +
              `must be unique.` +
              (culprit
                ? ` Earlier replacement ${culprit.replacementIndex + 1} in this batch created an additional match.`
                : '') +
              ` Include more surrounding context from the one you mean, or set replace_all: true on this replacement to change every occurrence.` +
              (redactedSnippet ? `\nMatching locations on disk:\n${redactedSnippet}` : '')
            pushFailure(index, startOf(oldString), msg, {
              reason: 'ambiguous',
              matchCount: count,
              matchLines: lines,
              ...(occSnippets ? { actualLineRange: occSnippets.lineRange } : {}),
              ...(redactedSnippet ? { actualSnippet: redactedSnippet } : {}),
              ...(culprit ? { shiftedByReplacementIndex: culprit.replacementIndex } : {}),
            })
            continue
          }
          // Splice by index rather than `content.replace(oldString, newString)` so `$`
          // patterns in new_string land verbatim. count === 1 here.
          const at = content.indexOf(oldString)
          const boundary = boundaryOnly(oldString, newString)
          const after = content[at + oldString.length]
          if (boundary !== null && after !== undefined && after !== '\n') {
            skipped.push({ position: index + 1, shape: boundary })
            continue
          }
          const spliced = content.slice(0, at) + newString + content.slice(at + oldString.length)
          appliedSteps.push({ replacementIndex: index, before: content, after: spliced })
          spans = addChangeSpan(spans, content, spliced)
          content = spliced
        }

        // Every replacement was checked before this: a batch that refuses ANY of them
        // writes nothing, leaving disk byte-identical to `oldContent`.
        if (failures.length) {
          const primary = failures[0]!.structured
          const structuredFailures = failures.map((f) => f.structured)
          const code =
            primary.reason === 'ambiguous'
              ? 'AMBIGUOUS_MATCH'
              : primary.reason === 'redaction_blocked'
                ? 'BLOCKED'
                : 'REPLACEMENT_FAILED'
          return {
            error: batchFailureError(path, replacements.length, failures),
            code,
            path,
            revision: diskRevision,
            replacementIndex: primary.replacementIndex,
            reason: primary.reason,
            ...(primary.matchCount !== undefined ? { matchCount: primary.matchCount } : {}),
            ...(primary.matchLines ? { matchLines: primary.matchLines } : {}),
            ...(primary.actualLineRange ? { actualLineRange: primary.actualLineRange } : {}),
            ...(primary.actualSnippet ? { actualSnippet: primary.actualSnippet } : {}),
            ...(primary.shiftedByReplacementIndex !== undefined
              ? { shiftedByReplacementIndex: primary.shiftedByReplacementIndex }
              : {}),
            failures: structuredFailures,
          }
        }

        const skippedNote =
          skipped.length === 0
            ? null
            : skipped
                .map(({ position, shape }) =>
                  shape === 'removed'
                    ? `replacement ${position} was skipped, nothing was changed for it: its new_string is its old_string minus the trailing newline, so the only thing it changes is the line break between that text and the line after it (applying it would run the two lines together). To join two lines on purpose, include the next line in old_string.`
                    : `replacement ${position} was skipped, nothing was changed for it: its new_string is its old_string plus a trailing newline, so the only thing it changes is the line break after that text (applying it would move the rest of that line down). To split a line on purpose, include the text that follows it in old_string.`,
                )
                .join('\n')

        const alreadyNote =
          alreadyApplied > 0
            ? `${alreadyApplied} of these edits ${alreadyApplied === 1 ? 'was' : 'were'} already in the file (its new_string is there and its old_string is not): nothing to do for ${alreadyApplied === 1 ? 'it' : 'them'}.`
            : null
        if (content === oldContent) {
          const identical = replacements.filter(
            (r) => typeof r.old_string === 'string' && r.old_string === r.new_string,
          ).length
          const note =
            alreadyNote ??
            (identical > 0
              ? `Nothing changed: ${identical === 1 ? 'the replacement’s new_string is' : `${identical} replacements’ new_string are`} identical to old_string, so the file is exactly as it was. Write the text you want in new_string.`
              : 'Nothing changed: the file is exactly as it was.')
          return {
            path,
            ok: true,
            replacementsApplied: 0,
            alreadyApplied,
            totalLines: countLines(oldContent),
            revision: diskRevision,
            note: skippedNote ?? note,
            ...(skippedNote ? { skippedNote } : {}),
          }
        }

        if (onFileDiff) onFileDiff({ path, oldContent, newContent: content })

        const checked = await writeAndCheck(path, content)
        // The after-write hook (a formatter) is best-effort on top of a
        // successful write; its failure must not fail the write.
        if (onAfterWrite) await onAfterWrite(path).catch((_error) => {})

        if (onFileChange) onFileChange({ type: 'modified', path })

        // Show the edited regions as they now read, numbered. If an after-write
        // formatter rewrote the file (sorting imports or wrapping calls), compute
        // discrete post-format hunks so every affected declaration is visible.
        let finalContent = content
        let formatted = false
        if (onAfterWrite) {
          const reread = await backend.readFile(path).catch((_error) => null)
          if (typeof reread === 'string' && reread !== '' && reread !== content) {
            finalContent = reread
            formatted = true
            spans = diffChangeSpans(oldContent, reread)
          }
        }
        const excerpt = renderEditExcerpt(finalContent, expandDeclarationSpans(finalContent, spans))
        const refused = new Set(skipped.map((s) => s.position))
        const dropped = replacements
          .map((r, i) => ({ ...r, position: i + 1 }))
          .filter(
            (
              r,
            ): r is {
              old_string: string
              new_string: string
              replace_all?: unknown
              position: number
            } =>
              !refused.has(r.position) &&
              typeof r.old_string === 'string' &&
              typeof r.new_string === 'string' &&
              r.old_string.endsWith('\n') &&
              r.new_string !== '' &&
              !r.new_string.endsWith('\n'),
          )
        const syntax = await syntaxErrorAfterWrite(path, checked)
        const which =
          dropped.length === 1
            ? `replacement ${dropped[0].position}`
            : `replacements ${dropped.map((r) => r.position).join(', ')}`
        const located = dropped.flatMap((r) => {
          const line = fusedLine(finalContent, r.new_string)
          return line ? [line] : []
        })
        const fused = located.slice(0, 3)
        const fusedOmitted = located.length - fused.length
        const shownFused = fused
          .map((l) => `  ${l.line}: ${l.text.length > 200 ? `${l.text.slice(0, 200)}…` : l.text}`)
          .join('\n')
        const fusedNote =
          syntax.syntaxError && located.length > 0
            ? 'A replacement removed a line break. Check whether the join was intended; the ' +
              'parser diagnostic below may have another cause.\n' +
              `Joined by ${which}:\n` +
              shownFused +
              (fusedOmitted > 0
                ? `\n  (${fusedOmitted} more joined line(s); read_file ${path})`
                : '') +
              `\n${syntax.syntaxError}`
            : null

        return {
          path,
          ok: true,
          replacementsApplied: replacements.length - alreadyApplied - skipped.length,
          revision: computeContentRevision(finalContent),
          ...(formatted ? { formatted: true } : {}),
          ...(fusedNote
            ? { syntaxError: fusedNote }
            : {
                ...(dropped.length > 0 && located.length > 0
                  ? {
                      newlineNote: `${dropped.length === 1 ? 'A replacement' : `${dropped.length} replacements`} removed the line break after the replaced text (old_string ended with a newline, new_string does not), so the next line now continues on the same line. Check the excerpt; add the newline back if that was not intended.`,
                    }
                  : {}),
                ...syntax,
              }),
          ...(syntax.sameModuleNote ? { sameModuleNote: syntax.sameModuleNote } : {}),
          ...(skippedNote ? { skippedNote } : {}),
          ...(alreadyApplied > 0 ? { alreadyApplied, note: alreadyNote } : {}),
          totalLines: countLines(finalContent),
          ...(excerpt ? { excerpt: sanitizeFileContent(excerpt, path) } : {}),
        }
      } catch (e: unknown) {
        return { error: `Failed to edit ${path}: ${(e as Error).message}` }
      }
    },

    async search_files(input) {
      const pattern = input.pattern as string
      const path = resolve((input.path as string) || '')
      const include = input.include as string | undefined
      // Lines of surrounding context per match. The executor reaches for
      // `grep -A 20` through the shell because this tool could not express it;
      // bounded so a broad pattern cannot pull the whole tree into the reply.
      const rawContext = Number(input.contextLines ?? input.context)
      const contextLines = Number.isFinite(rawContext)
        ? Math.min(Math.max(Math.trunc(rawContext), 0), MAX_SEARCH_CONTEXT_LINES)
        : 0

      // `--include` has no brace expansion inside the quoted grep argument, so
      // a brace group is expanded here and grep gets one --include per pattern.
      const includes = include ? expandBraceGlob(include) : []
      if (includes === null) return { error: INCLUDE_GLOB_ERROR }

      const symlinkErr = await checkSymlink(path)
      if (symlinkErr) return { error: symlinkErr }
      try {
        const globArg = includes.length
          ? includes.map((p) => `--include=${shellQuote(p)}`).join(' ')
          : ''
        // With context, grep emits `file-line-content` for context lines and
        // `file:line:content` for matches, plus `--` group separators. Both
        // shapes are parsed below; without context the output is unchanged.
        const contextArg = contextLines > 0 ? `-C ${contextLines}` : ''
        // Extended regex, the dialect a pattern like `useTransitions|BrowserRouter`
        // is written in: as a basic regex its `|` was a literal character and the
        // search found nothing (X1 run sol-m07). A pattern that is not a valid
        // extended regex (`foo(` — an unbalanced paren) makes grep exit 2; it is
        // then searched as the plain text it was meant as.
        // -H: a search scoped to one file printed `line:content` with no file, and every match
        // came back `{file: "", line: 0}` (X1 flash-m62).
        const grepArgs = `-rnH ${globArg} ${contextArg} ${grepExcludeArgs(path)} --max-count=${MAX_SEARCH_RESULTS} -- ${shellQuote(pattern)} ${shellQuote(path)}`
        const result = await backend.run(
          `{ grep -E ${grepArgs}; s=$?; if [ "$s" -eq 2 ]; then grep -F ${grepArgs}; fi; } 2>/dev/null || true`,
          { timeout: SEARCH_TIMEOUT_MS },
        )
        // grep emits `<file>:<line>:<content>`, so redaction runs PER MATCH on the
        // content alone: the file prefix would otherwise hide an env assignment from
        // the line-anchored env pattern, and knowing each match's own path is what
        // lets a hit inside a .env get full treatment while source stays verbatim.
        const output = stripControlChars(result.stdout.trim())
        if (!output) return { pattern, path, matches: [] }

        const cap =
          contextLines > 0 ? MAX_SEARCH_RESULTS * (contextLines * 2 + 2) : MAX_SEARCH_RESULTS
        const matches = output
          .split('\n')
          .slice(0, cap)
          .filter((line) => line !== '--')
          .map((line) => {
            const hit = line.match(/^(.+?):(\d+):(.*)$/)
            if (hit) {
              return {
                file: hit[1],
                line: parseInt(hit[2]),
                content: sanitizeFileContent(hit[3], hit[1]),
                ...(contextLines > 0 ? { match: true } : {}),
              }
            }
            const ctx = contextLines > 0 ? line.match(/^(.+?)-(\d+)-(.*)$/) : null
            if (ctx) {
              return {
                file: ctx[1],
                line: parseInt(ctx[2]),
                content: sanitizeFileContent(ctx[3], ctx[1]),
                match: false,
              }
            }
            return { file: '', line: 0, content: sanitizeFileContent(line, '') }
          })
        return { pattern, path, matches }
      } catch (e: unknown) {
        if (isCommandTimeout(e))
          return {
            error: searchTimeoutError(
              'search_files',
              path,
              pattern,
              SEARCH_TIMEOUT_MS / 1000,
              `Give \`path\` the subdirectory you mean and narrow with \`include\` ` +
                `(e.g. "*.ts"), or use find_files with the directory in the pattern.`,
            ),
          }
        return { error: `Search failed: ${(e as Error).message}` }
      }
    },

    async find_files(input) {
      const pattern = input.pattern as string
      const path = resolve((input.path as string) || '')

      // A missing/empty pattern would otherwise reach shellQuote(undefined) and throw
      // the cryptic "Cannot read properties of undefined (reading 'replace')" — give the
      // executor a clear, actionable error so it can retry instead of losing the call.
      if (typeof pattern !== 'string' || pattern.trim() === '')
        return {
          error:
            'find_files requires a non-empty "pattern" argument (a filename or glob, e.g. "*.tsx" or "index.ts").',
        }
      // `find` has no brace expansion either — the pattern is shell-quoted
      // before it reaches it — so `*.{ts,tsx}` expands here into one predicate
      // per alternative (xr-molecule-flash-m199).
      const patterns = expandBraceGlob(pattern)
      if (patterns === null) return { error: FIND_PATTERN_ERROR }

      const symlinkErr = await checkSymlink(path)
      if (symlinkErr) return { error: symlinkErr }
      // The directory the PATTERN itself names (`node_modules` +
      // `@molecule/api-resource-user/dist/*.d.ts`) becomes the search root. Matched
      // against the whole path with an implicit "any parent" anchor, the pattern
      // made `find` visit every entry below `path` — the whole dependency tree,
      // which hit the 10 s deadline with no result at all while the one directory
      // the model meant answered a `list_files` instantly (xr-molecule-flash-m94).
      // A bare first segment (`helpers/*`) is left alone on purpose: it means "any
      // `helpers/` below the root" (xr-molecule-flash-m77, see literalDirPrefix).
      // An npm scope under a `node_modules` root is the exception the root enables:
      // `@molecule/app-markdown*/package.json` names `<root>/@molecule` and nothing
      // else, and un-narrowed it walked the whole dependency tree into the deadline
      // (xr-molecule-flash-l65).
      // Brace alternatives may each name a directory (`{src/a,src/b}/*.ts`),
      // so a narrowing prefix is used only when every expansion agrees on it.
      const prefixes = patterns.map((p) => literalDirPrefix(p, path))
      const prefixDir = prefixes.every((p) => p === prefixes[0]) ? prefixes[0] : null
      let findRoot = path
      let findArgs = findArgsForPatterns(patterns)
      let missingPrefix: string | undefined
      try {
        if (prefixDir) {
          const candidate = `${path.replace(/\/+$/, '')}/${prefixDir}`
          const probe = await backend.run(`test -d ${shellQuote(candidate)}`, {
            timeout: SEARCH_TIMEOUT_MS,
          })
          if (probe.exitCode === 0) {
            findRoot = candidate
            // The remainder keeps the `-path` form: `*` crosses `/`, so a `.d.ts`
            // in `dist/utilities/` is still found (see findPathArgs).
            findArgs = joinFindArgs(
              patterns.map((p) =>
                findPathArgs(p.replace(/^(?:\.?\/)+/, '').slice(prefixDir.length + 1)),
              ),
            )
          } else {
            missingPrefix = `"${candidate}" does not exist; searched all of ${path}.`
          }
        }
        // `findPatternArgs`, not `-name`: a pattern with a `/` in it
        // (`helpers/*`, `e2e/*.spec.ts`) matched nothing at all, because `-name`
        // compares it against the basename (xr-molecule-flash-m77).
        const result = await backend.run(
          `find ${shellQuote(findRoot)} ${findPruneArgs(findRoot)} ${findArgs} -print 2>/dev/null | head -${MAX_FIND_RESULTS}`,
          { timeout: SEARCH_TIMEOUT_MS },
        )
        const files = result.stdout.trim().split('\n').filter(Boolean)
        // A slash changes what the pattern means — the whole path, not the file
        // name — and an empty result does not say so, so the model reads it as
        // "no such file" and goes looking elsewhere. Name the rule on the miss.
        const missNote =
          files.length === 0 && pattern.includes('/')
            ? `"${pattern}" contains a "/", so it was matched against each file's PATH below ${path} (a leading "*/" is implicit), not against the file name — no path matched it. list_files shows the real entries.`
            : undefined
        const notes = [missingPrefix, missNote].filter((n): n is string => Boolean(n))
        return { pattern, path, files, ...(notes.length ? { note: notes.join(' ') } : {}) }
      } catch (e: unknown) {
        if (isCommandTimeout(e))
          return {
            error: searchTimeoutError(
              'find_files',
              findRoot === path ? path : `${findRoot} (under ${path})`,
              pattern,
              SEARCH_TIMEOUT_MS / 1000,
              `Give \`path\` the directory you mean (a package's own folder rather than all of ` +
                `${path}) or use list_files on it, and keep the pattern narrow.`,
            ),
          }
        return { error: `Find failed: ${(e as Error).message}` }
      }
    },

    async create_directory(input) {
      const path = await resolveWrite(input.path as string)
      const parentPath = path.substring(0, path.lastIndexOf('/')) || root
      const symlinkErr = await checkSymlink(parentPath)
      if (symlinkErr) return { error: symlinkErr }
      try {
        await backend.run(`mkdir -p ${shellQuote(path)}`)
        if (onFileChange) onFileChange({ type: 'created', path })
        return { path, ok: true }
      } catch (e: unknown) {
        return { error: `Failed to create directory ${path}: ${(e as Error).message}` }
      }
    },

    async rename_file(input) {
      // Both ends: moving a package's file OUT is as much a change to the installed
      // package as moving one in.
      const oldPath = await resolveWrite(input.old_path as string)
      const newPath = await resolveWrite(input.new_path as string)
      const oldSymlinkErr = await checkSymlink(oldPath)
      if (oldSymlinkErr) return { error: oldSymlinkErr }
      const newParent = newPath.substring(0, newPath.lastIndexOf('/')) || root
      const newSymlinkErr = await checkSymlink(newParent)
      if (newSymlinkErr) return { error: newSymlinkErr }
      try {
        await backend.run(`mkdir -p ${shellQuote(newPath.substring(0, newPath.lastIndexOf('/')))}`)
        await backend.run(`mv ${shellQuote(oldPath)} ${shellQuote(newPath)}`)
        if (onFileChange) {
          onFileChange({ type: 'deleted', path: oldPath })
          onFileChange({ type: 'created', path: newPath })
        }
        return { old_path: oldPath, new_path: newPath, ok: true }
      } catch (e: unknown) {
        return { error: `Failed to rename ${oldPath}: ${(e as Error).message}` }
      }
    },

    async delete_file(input) {
      const path = await resolveWrite(input.path as string)
      const symlinkErr = await checkSymlink(path)
      if (symlinkErr) return { error: symlinkErr }
      try {
        await backend.deleteFile(path)
        if (onFileChange) onFileChange({ type: 'deleted', path })
        return { path, ok: true }
      } catch (e: unknown) {
        return { error: `Failed to delete ${path}: ${(e as Error).message}` }
      }
    },

    async exec_command(input) {
      const rawCommand = input.command as string
      const cwd = input.cwd ? resolveExecCwd(input.cwd as string, rawCommand) : root

      // A model that sent the command under another name (`cmd`, `script`, …)
      // has already been normalized by guardToolExecute; reaching here with
      // nothing means there is genuinely no command. Say so in the terms that
      // let the model fix it. It used to fall through to
      // checkBlockedCommand(undefined) and die with "Cannot read properties of
      // undefined (reading 'match')" — the executor read that as a broken shell,
      // stopped verifying, and ended the turn claiming all checks passed while
      // seven acceptance checks failed (X0 rehearsal 83, 2026-09-16).
      if (typeof rawCommand !== 'string' || rawCommand.trim() === '') {
        return { error: missingParamError(TOOL_SCHEMAS.exec_command, input, ['command']) }
      }

      if (blockDangerousCommands) {
        const blocked = checkBlockedCommand(rawCommand)
        if (blocked) return { error: blocked }
      }

      // Consumer-specific guard (see ToolBuildConfig.blockCommand) — an environment can
      // veto commands the generic dangerous-command check can't know about.
      if (blockCommand) {
        const blocked = blockCommand(rawCommand, cwd)
        if (blocked) return { error: blocked }
      }

      // A FOREGROUND command that starts a server never returns: it holds this tool for its whole
      // budget and — behind `| tail`, the way these probes are usually written — prints nothing
      // until it does. X1 xr-molecule-flash-m167 (+19:16 → +24:04) sent
      // `npx tsx --env-file=.env /tmp/probe.mts | tail -15` where the script imports the app's
      // `api/src/server.ts` and calls `create(0)`, whose `listen()` keeps the process alive; the
      // run waited 290 s and was then told to "run a smaller unit". Refused BEFORE anything runs,
      // with the two shapes that work: a background launch (which the platform tracks and hands a
      // task id for) or a probe of the API already on :4000.
      if (input.run_in_background !== true) {
        const server = await foregroundServerCommand(rawCommand, (path) => backend.readFile(path))
        if (server) {
          return {
            error: serverCommandRefusal(
              server,
              Math.max(1, Math.round((commandBudgetMs ?? 290_000) / 1000)),
            ),
          }
        }
        // The same never-returns class, one handle lower: a standalone script that launches a
        // browser and never closes it. X1 xr-molecule-flash-m257 (+10:44 → +15:34) ran a 30-line
        // `fav-probe.mjs` whose `const browser = await chromium.launch()` had no `close()`; Chromium
        // is a live handle, so Node never exited. Behind `| tail` it printed nothing, the tool
        // waited its whole 290 s budget, and the over-budget message then advised "run it in the
        // background" — which only moves the hang. The source reading is narrow and closed-world
        // (browser-probe.ts): an alias, a helper, a context/page disposal or any other cleanup path
        // is left alone.
        const browserProbe = await foregroundBrowserProbe(rawCommand, (path) =>
          backend.readFile(path),
        )
        if (browserProbe) {
          return {
            error: browserProbeRefusal(
              browserProbe,
              Math.max(1, Math.round((commandBudgetMs ?? 290_000) / 1000)),
              /\|\s*(?:tail|head)\b/.test(rawCommand),
            ),
          }
        }
      }

      // Diagnostic runs need readable failure traces. A proof-capable deployed run retains its
      // own settings; diagnosisTraceCommand owns both decisions and uses the backend's readers.
      const traced = await diagnosisTraceCommand({
        command: rawCommand,
        cwd,
        readFile: (path) => backend.readFile(path),
        readDir: (path) => backend.readDir(path),
        approvedExclusions: excludedTestTitles?.() ?? [],
      })
      const requestScope = requestScopedCommand(
        traced.command,
        excludedTestTitles?.() ?? [],
        shellQuote,
      )
      let command = requestScope.command

      // A leading `sleep N; <read of a background task's log>` is a hand-rolled poll, and the
      // platform knows the task's state better than the log's tail does (see
      // {@link backgroundTaskState}): X1 xr-molecule-flash-m105 slept 225 s this way, two of the
      // three on tasks that had already ended. The sleep is dropped and the rest of the command
      // runs at once; with no background task behind it, the sleep is left exactly as sent — the
      // tool's own budget is the existing bound.
      const sleepPeek = leadingSleepPeek(command)
      const peekedTask = sleepPeek
        ? await backgroundTaskState(backend, command, sleepPeek.seconds, waitCeilingMs)
        : null
      const sleepNote = peekedTask?.note ?? null
      if (sleepPeek && peekedTask) {
        command = sleepPeek.rest
        if (!command) {
          return {
            status: 'task_state',
            note: peekedTask.note,
            ...(peekedTask.slice.trim() ? { outputSoFar: sanitizeOutput(peekedTask.slice) } : {}),
          }
        }
      }

      // The supplied suite's own budget. A run whose runner config sets a different per-test
      // timeout or worker count measures a run the grader never sees: xr-molecule-flash-m169 wrote
      // a 60 s wrapper config, the platform proved the suite on it, and the official 15 s grader
      // then failed five tests the proof could never show. The suite's values are put back on the
      // runner's own arguments — the one place Playwright lets them win over every config — and the
      // result carries the sentence. The consumer reads the configs (it knows where the suite and
      // its base live); this tool only writes the flags where they belong. Before the background
      // branch, so a task launch and a foreground run carry them alike.
      let budgetNote: string | null = null
      const budget: SuiteBudgetOutcome = { pinned: [], config: null, values: {}, drift: {} }
      if (config?.suiteBudget !== undefined && isPlaywrightRunCommand(command)) {
        try {
          const pin = await config.suiteBudget(command, cwd)
          if (pin !== null && pin !== undefined) {
            budgetNote = pin.note
            if (pin.flags.length > 0) {
              const pinned = suiteRunBudgetCommand(command, pin.flags)
              command = pinned.command
              budget.pinned = pinned.placed
            }
            // The settings with no Playwright flag are carried by a config the consumer wrote
            // outside the supplied suite: this run loads that one instead of the config it named.
            if (pin.config !== undefined && pin.config !== '') {
              const configured = suiteRunConfigCommand(command, pin.config)
              if (configured.placed) {
                command = configured.command
                budget.config = pin.config
              }
            }
            budget.values = pin.values ?? {}
            budget.drift = pin.drift ?? {}
          }
        } catch (_error) {
          // A consumer's scan that fails changes nothing: the command runs exactly as asked.
        }
      }

      // Detached: start it, hand back a handle, let the turn continue. A
      // command that outlives the tool's ceiling is otherwise simply lost —
      // measured across six agent runs, ten of them were killed at the
      // ceiling for 49 minutes, 11% of all wall clock, every one returning
      // nothing because it was piped through tail/grep. A full test suite or a
      // slow production build could not be run at all, so the executor ran
      // smaller and smaller pieces, or reported a result it never saw.
      //
      // Output goes to a file the executor reads with read_file (which takes
      // offset/limit, so a long log is cheap to follow), and an `.exit` file
      // appears when it finishes — so "is it done?" is a read, not a poll that
      // blocks a turn.
      // A command that declares its OWN budget larger than this tool's ceiling,
      // and whose output is withheld until the pipeline ends, would be stopped
      // at the ceiling having printed nothing. It used to be REFUSED ("Nothing
      // was run") — which cost the executor a whole step in 48 of 48
      // conversations that tried one (production analytics, 2026-09-26). It
      // now runs in the background instead: the step does the work, and the
      // executor gets a handle to wait on.
      const ceilingSeconds = commandBudgetMs ? Math.max(1, Math.round(commandBudgetMs / 1000)) : 0
      const declaredSeconds = commandBudgetMs ? declaredBudgetSeconds(command, input.timeout) : 0
      // A Playwright run with its output held back by a pipe is backgrounded without
      // declaring a budget too: a suite routinely outlasts the ceiling, and killed there
      // behind `| tail` it returns nothing (X1 flash-m29 lost a 290 s run that way).
      // A short one still comes back as a foreground result, through the grace below.
      // A Playwright command that runs no test is not one of these either: `playwright test
      // --list` piped through `tail` takes two seconds, and backgrounding it costs the round
      // trip `wait_for_task` owes the executor (flash-m79's config check).
      const overCeiling =
        commandBudgetMs !== undefined &&
        ((outputIsWithheldUntilExit(command) &&
          (declaredSeconds > ceilingSeconds || isPlaywrightRunCommand(command))) ||
          // A redirected Playwright run shows nothing either (`> out.txt`), and was killed at
          // the ceiling with 38 tests unrun (X1 flash-m36).
          (isPlaywrightRunCommand(command) && outputRedirectTarget(command) !== null))

      if (input.run_in_background === true || overCeiling) {
        const id = `mol-bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const log = `/tmp/${id}.log`
        const exitFile = `/tmp/${id}.exit`
        const script = `/tmp/${id}.sh`
        try {
          // The command goes to a FILE rather than through nested quoting:
          // an executor's commands routinely carry quotes, heredocs and
          // newlines, and re-quoting them into a detached `sh -c` is how a
          // background runner corrupts the very thing it is running.
          // The platform moved this run to the background because its own bound could not fit
          // this tool's ceiling — and in the background the ceiling no longer applies, so the
          // `timeout N` the executor wrote to fit it is the only bound left, and it kills the
          // walk mid-run with no tally (X1 xr-molecule-flash-m143 +24:45). Lift it from the
          // statement that runs the suite.
          //
          // A run the EXECUTOR detached itself is lifted too when its bound is not a bound for
          // the walk: a number no larger than this tool's ceiling is the ceiling written down
          // (`timeout 290` beside a 290 s ceiling), and a number shorter than the whole walk the
          // consumer measured kills it just the same (xr-molecule-flash-m200: a deployed walk
          // killed at test 103 of 138 by `timeout 290` beside a 290 s ceiling). A bound that is a
          // real budget for the walk is kept (`timeout 900`).
          let wholeRunMs: number | null = null
          let lifted: { command: string; seconds: number | null } = { command, seconds: null }
          if (overCeiling && input.run_in_background !== true) {
            lifted = withoutSuiteTimeout(command)
          } else if (input.run_in_background === true && isSuiteRunCommand(command)) {
            const candidate = withoutSuiteTimeout(command)
            if (candidate.seconds !== null && candidate.seconds > 0) {
              let measured: number | null = null
              try {
                measured = (await suiteRunMs?.(command, cwd)) ?? null
              } catch (_error) {
                // A consumer's reading that fails changes nothing: the ceiling rule still runs.
                measured = null
              }
              const fitsCeiling =
                ceilingSeconds > 0 &&
                candidate.seconds <= ceilingSeconds + CEILING_FITTED_SLACK_SECONDS
              const shorterThanWalk =
                measured !== null &&
                Number.isFinite(measured) &&
                measured > 0 &&
                candidate.seconds * 1000 < measured
              if (fitsCeiling || shorterThanWalk) {
                lifted = candidate
                // The duration is named only when it is what justifies the lift: a measured walk
                // shorter than the bound says nothing about why a ceiling-sized bound goes.
                wholeRunMs = shorterThanWalk ? measured : null
              }
            }
          }
          if (lifted.seconds !== null) command = lifted.command
          // Keep the log growing while it runs (see streamingBackgroundCommand):
          // an empty log is what wait_for_task reads as stuck.
          // The request's own exclusions ride along: a `--grep-invert` that names one of them is
          // the proof scope written as a flag, not a diagnosis, so it keeps the suite's retries
          // (xr-molecule-flash-m170 +33:16). The getter is the host's, read here at launch time.
          // The standard Playwright machine report this run may carry, at a path derived from the
          // task's own id: unique per launch, and still findable from the id after a process
          // restart (see reportByTask). A run whose reporter set is not this tool's to place — or
          // one that already writes a report of its own — comes back with no report path and is
          // launched exactly as before.
          //
          // Whether this launch IS the platform's graded proof is a HOST fact, read off the symbol
          // `PLATFORM_PROOF` that only host code can set on the input object — not from a JSON key
          // in the model's arguments, which the model would control (a `platform_proof` key it
          // writes is an unknown input key and is ignored). A launch without the mark is read
          // exactly as before.
          const streaming = streamingBackgroundCommand(
            command,
            {
              approvedExclusions: excludedTestTitles?.() ?? [],
              platformProof: isPlatformProofLaunch(input),
            },
            playwrightReportPathFor(id),
          )
          // A command that starts the suite more than once is refused here, before anything is
          // written or launched: each walk measures the same code, and only the last is rewritten
          // (X1 xr-molecule-flash-m157 +14:02 — two whole walks chained with `;`).
          if (streaming.error) return { error: streaming.error }
          if (streaming.reportPath !== undefined) reportByTask.set(id, streaming.reportPath)
          // This tool already backgrounds the script. If its last statement also uses `&`,
          // let the same shell wait for that child and preserve its exit code. Inferring its
          // completion from output cannot work for silent commands such as `true &`.
          // The parser reads the outer shell: an inner `sh -c '… &'` has its own job table.
          if (endsInBackground(streaming.command)) {
            streaming.command += '\nwait "$!"'
          }
          // …and the trace flag this tool added (above), which the streaming rewrite never saw:
          // its changes are what this branch reports the run's own settings in.
          if (traced.change) streaming.changes.unshift(traced.change)
          if (requestScope.note) streaming.changes.unshift(requestScope.note)
          // Said once, in the result that also hands back the task id or the run's output.
          if (lifted.seconds !== null) {
            streaming.changes.unshift(
              wholeRunMs !== null
                ? `Dropped your \`timeout ${lifted.seconds}\` from the suite run: a whole walk takes ` +
                    `~${durationText(wholeRunMs)} and runs in the background, where it is bounded by ` +
                    '`wait_for_task` and the turn’s deadline — the bound would only have killed the walk.'
                : `Dropped your \`timeout ${lifted.seconds}\` from the suite run: in the background it ` +
                    'is bounded by `wait_for_task` and the turn’s deadline, not by this tool’s ' +
                    'ceiling, so the bound you wrote would only have killed the walk.',
            )
          }
          // A whole-suite run starves the sandbox it shares with the app and with
          // every command the executor sends next, so it starts at lower CPU and
          // IO priority (see suiteRunPriorityLaunch). Foreground runs are never
          // touched, and a sandbox without the tools runs it unchanged.
          // The command runs in bash, the shell a foreground command runs in (the backend's
          // `bash -c`), so moving a command to the background never changes what its text means:
          // under `sh` (dash in a Debian image) `&>` backgrounds, `[[` is not a command, and `((`
          // opens two subshells instead of an arithmetic test.
          const prioritized = suiteRunPriorityLaunch(
            streaming.command,
            `${BACKGROUND_SCRIPT_SHELL} ${script} > ${log} 2>&1; echo $? > ${exitFile}`,
          )
          // The target comes back without its shell quotes (`> '/tmp/x.log'` is `/tmp/x.log`);
          // `posix.resolve` leaves an absolute one absolute and places a relative one under the
          // cwd the command ran in (X1 flash-m134 +31:20: `${cwd}/${target}` produced
          // `/workspace/'/tmp/…'`, a path nothing writes).
          const ownTarget = outputRedirectTarget(streaming.command)
          const ownFile = ownTarget === null ? null : posix.resolve(cwd, ownTarget)
          if (ownFile) outputFileByTask.set(id, ownFile)
          // Nothing is recorded about the inline-failure switch here: every background launch is
          // given it, so the command says nothing about what the log will carry. A wait reads the
          // log itself (see inlineFailuresByTask).
          runByTask.set(id, { command: streaming.command, cwd })
          const launched = launchedByBackend.get(backend) ?? new Set<string>()
          launched.add(id)
          launchedByBackend.set(backend, launched)
          await backend.writeFile(script, `${streaming.command}\n`)
          await backend.writeFile(taskStopFile(id), taskStopScript(id))
          if (prepareBackgroundScript)
            await prepareBackgroundScript(script, `${streaming.command}\n`)
          // The clock the grace return below reports a stopped run against: the command is
          // started here, and how long it ran is what a stop at its own bound is read from.
          const launchedAt = Date.now()
          await backend.run(
            `nohup sh -c ${shellQuote(prioritized.launch)} ` +
              `> /dev/null 2>&1 & echo $! > /tmp/${id}.pid`,
            { cwd, timeout: 15_000 },
          )
          // A command backgrounded only for the budget it ASKED for often ends in
          // seconds (a Hurl suite: 37 ms). Handing it back as a task cost a
          // wait_for_task round trip each time (X1 flash-m20, twice in ten
          // minutes), so wait a short grace first and return a finished command
          // exactly as a foreground run returns. A redundant final `&` is followed by `wait`
          // above, so this file also carries the actual child status in that case.
          if (overCeiling && input.run_in_background !== true) {
            const graceUntil = Date.now() + overCeilingGraceMs
            while (Date.now() < graceUntil) {
              let code: number | null = null
              try {
                code = exitCodeIn(await backend.readFile(exitFile))
              } catch (_error) {
                // No exit file yet: still running.
                code = null
              }
              if (code !== null) {
                let output = ''
                try {
                  output = await backend.readFile(log)
                } catch (_error) {
                  // Finished without writing anything: an empty output is still a result.
                  output = ''
                }
                const stdout = sanitizeOutput(truncateMiddle(output, MAX_OUTPUT_SIZE))
                // A grace return is a foreground-shaped result, so it carries the same stop: this
                // command was started because its output is withheld until it ends (a Playwright
                // run behind a pipe), and a run that printed a tally accounting for fewer tests
                // than it announced was stopped — not "Finished … with exit code 0" (the pipeline's
                // 0 is the filter's). No tool budget applies to a detached run, so the command's
                // own `timeout` is the only bound here.
                const cut = commandCutRun(
                  command,
                  { exitCode: code, stdout, stderr: '' },
                  Date.now() - launchedAt,
                  0,
                  output,
                )
                // The machine report is read here exactly as a wait reads it: a grace return is the
                // same finished run, handed back without a task id.
                const graceReport =
                  streaming.reportPath === undefined
                    ? null
                    : await readPlaywrightRunReport(backend, streaming.reportPath, sanitizeOutput)
                const causes = await finishedFailureCauses(output, {
                  command: streaming.command,
                  cwd,
                  log: ownFile ?? log,
                })
                if (cut) {
                  return {
                    stdout,
                    stderr: '',
                    status: CUT_AT_BUDGET,
                    exitCode: cut.exitCode,
                    cutRun: cut,
                    ...(output.length > MAX_OUTPUT_SIZE
                      ? { truncated: true, fullOutput: log }
                      : {}),
                    error:
                      (sleepNote ? `${sleepNote} ` : '') +
                      (budgetNote ? `${budgetNote} ` : '') +
                      cutRunSentence(cut) +
                      // A suite stopped in the background is never sent to the background again:
                      // the sentence says what to do, and the advice's reason (it “takes the run
                      // off this budget and writes its output to a log”) has already happened.
                      (cut.background
                        ? ''
                        : ` ${
                            isSuiteRunCommand(command)
                              ? SUITE_OVER_BUDGET_ADVICE
                              : SPLIT_WORK_ADVICE
                          }`),
                    ...(graceReport === null ? {} : { runReport: graceReport }),
                    ...(causes === null ? {} : { note: causes }),
                  }
                }
                // The exit file holds the PIPELINE's code: when a stage this rewrite could not
                // prove is output-only still follows the suite runner (`| tee run.log`), that code
                // is the filter's — report none and let the log's tally decide (m101 +25:54). The
                // note says this only when the parse found such a stage (m105 +08:12).
                const placement = suiteRunPipelinePlacement(streaming.command)
                const reported = suiteRunExitCode(code, output, placement.piped)
                const exitNote = suiteExitCodeNote(placement, reported)
                // The same question the foreground path asks: when the code is a filter's, say
                // which stage produced it (and what the output carries) rather than leaving a
                // 0 beside a printed error.
                const pipeNote =
                  reported === null
                    ? null
                    : pipelineExitCodeNote(streaming.command, reported, output)
                const notes = [
                  ...(sleepNote ? [sleepNote] : []),
                  ...(budgetNote ? [budgetNote] : []),
                  ...streaming.changes,
                  ...(exitNote === null ? [] : [exitNote]),
                  ...(causes === null ? [] : [causes]),
                ]
                return {
                  stdout,
                  stderr: '',
                  exitCode: reported,
                  ...(pipeNote === null ? {} : { exitCodeNote: pipeNote }),
                  ...(output.length > MAX_OUTPUT_SIZE ? { truncated: true, fullOutput: log } : {}),
                  ...finishedNotes(notes, causes),
                  ...suiteBudgetField(budget),
                  ...(graceReport === null ? {} : { runReport: graceReport }),
                }
              }
              await new Promise((r) => setTimeout(r, 1_500))
            }
          }
          return {
            taskId: id,
            log,
            exitFile,
            ...(peekedTask?.slice.trim() ? { outputSoFar: sanitizeOutput(peekedTask.slice) } : {}),
            ...suiteBudgetField(budget),
            note:
              (sleepNote ? `${sleepNote} ` : '') +
              (budgetNote ? `${budgetNote} ` : '') +
              (overCeiling
                ? declaredSeconds > ceilingSeconds
                  ? `This command asks for ${declaredSeconds}s, more than this tool's ${ceilingSeconds}s, and its ` +
                    'output only appears when it ends — so it was started in the background instead. '
                  : `A Playwright run can take longer than this tool's ${ceilingSeconds}s, and behind a pipe its ` +
                    'output only appears when it ends — so it was started in the background instead. '
                : '') +
              `Started in the background. Its output is written to ${log} and comes back as the ` +
              `stdout of wait_for_task when the command finishes (read_file cannot reach /tmp). If ` +
              `you have other work, do it and check back. If you need this result before you can ` +
              `continue, call wait_for_task with this taskId: it returns the moment the command ` +
              `ends, returns early when a failure cause repeats, and reports progress and the ` +
              `failures so far — never sleep and read the log by hand.` +
              (streaming.changes.length ? ` ${streaming.changes.join(' ')}` : '') +
              (prioritized.note ? ` ${prioritized.note}` : '') +
              (ownFile
                ? ` This command writes its own output to ${ownFile}, so the task log stays empty: wait_for_task reads that file when the command ends and reports its progress while it runs — never sleep and tail it by hand.`
                : ''),
          }
        } catch (e: unknown) {
          return {
            error: `Could not start the background command: ${(e as Error).message}`,
          }
        }
      }

      try {
        // exec_command runs installs/builds/tests — the old 30s hardcap killed
        // those spuriously; use the (generous, caller-configurable) budget.
        // With a command budget, the BACKEND runs the command under `timeout` in
        // its own shell (after any environment a consumer sources around it): an
        // overrun is stopped there, the whole process group, and everything
        // printed until then comes back with exit code 124 — instead of an outer
        // timeout discarding the run and its output together.
        // An inline interpreter program that only reads and writes local files (a `python3`
        // heredoc, `node -e`) finishes in milliseconds or never ends — xr-molecule-flash-m200
        // (+03:45) burned 291 s on a backtracking `re.findall` over a minified CSS file, then was
        // told to "run it in the background", which only moves the hang. It gets a short budget
        // instead of the build budget, and a cut says what it is (inline-script.ts).
        const inlineScript = inlineLocalScriptCommand(command)
        const toolCeilingMs =
          inlineScript === null
            ? commandBudgetMs
            : Math.min(commandBudgetMs ?? INLINE_SCRIPT_BUDGET_MS, INLINE_SCRIPT_BUDGET_MS)
        const budgetSeconds = toolCeilingMs ? Math.max(1, Math.round(toolCeilingMs / 1000)) : 0

        // A requested budget is honored DOWNWARD only. The model used to send
        // `timeout: 900000` for a test suite, the field was not declared so it
        // was silently dropped, and the command was killed at the ceiling with
        // no hint that a ceiling existed — costing a full budget per attempt
        // before the overrun message could teach anything (X0 R83/R84). Now the
        // ceiling is reported the FIRST time a larger one is asked for.
        const requestedMs = Number(input.timeout)
        const wantsMore =
          inlineScript === null &&
          Number.isFinite(requestedMs) &&
          requestedMs > 0 &&
          requestedMs > (toolCeilingMs ?? 0)
        const effectiveBudgetMs =
          Number.isFinite(requestedMs) && requestedMs > 0 && toolCeilingMs
            ? Math.min(requestedMs, toolCeilingMs)
            : toolCeilingMs
        const startedAt = Date.now()
        // The standard Playwright machine report, when this run names its own reporters
        // (`withPlaywrightRunReport`): `json` joins that set and its output goes to a file of this
        // call's own. A run that names no reporter is left exactly as written — its reporters are
        // the suite config's, and replacing them would stop writing what the executor configured.
        const reported = withPlaywrightRunReport(
          command,
          `/tmp/mol-pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${PLAYWRIGHT_REPORT_SUFFIX}`,
        )
        const result = await backend.run(reported.command, {
          cwd,
          timeout: execTimeoutMs,
          ...(effectiveBudgetMs ? { budgetMs: effectiveBudgetMs } : {}),
        })
        const elapsedMs = Date.now() - startedAt
        // Read once, after the run: the runner's own per-test identities and attachment paths, or
        // the honest absence of a report. Never a verdict — pass/fail stays the caller's reading.
        const runReport =
          reported.reportPath === null
            ? null
            : await readPlaywrightRunReport(backend, reported.reportPath, sanitizeOutput)
        // The clamped ask is only worth a line when the clamp was felt: a command
        // that asked for 600 s and finished in 25 s says nothing about splitting
        // work, and the note read as a warning about a run that had already
        // finished cleanly (xr-molecule-flash-m83 +53:11 — a Hurl run, 25 s).
        // Half the budget is the line; below it no smaller unit would have been
        // chosen any differently. A run that actually hit the ceiling is answered
        // by the exit-124 message below, not by this note.
        const ceilingNote =
          wantsMore &&
          budgetSeconds &&
          effectiveBudgetMs &&
          elapsedMs >= effectiveBudgetMs * CEILING_NOTE_MIN_USED
            ? `You asked for ${Math.round(requestedMs / 1000)}s; this tool's ceiling is ${budgetSeconds}s. ` +
              'Split the work into smaller commands (one test file, one build step) rather than ' +
              're-running the same long one.'
            : null
        // truncateMiddle (not truncate): a failing build/test/migration puts its
        // error at the TAIL, so keep the head AND the tail — head-only truncation
        // strands the executor with passing progress and no failure reason.
        // A command that only INSPECTS the workspace without printing arbitrary file content
        // (a pure source read, `ls`/`find`/`wc`) returns code, not an env dump: the code-safe
        // grade, as read_file uses (utilities.ts isReadOnlyInspection). A recursive search
        // (`.env` and JSON secret dumps are in its match set), an `.env` read, `env`/`printenv`
        // and an interpreter one-liner all keep the full name-keyed grade.
        const grade = isReadOnlyInspection(command)
          ? (s: string): string => sanitizeFileContent(s, 'printed.ts')
          : sanitizeOutput
        const stdout = grade(truncateMiddle(result.stdout, MAX_OUTPUT_SIZE))
        const stderr = sanitizeOutput(truncateMiddle(result.stderr, MAX_OUTPUT_SIZE))
        const causes = isSuiteRunCommand(command)
          ? await finishedFailureCauses(`${result.stdout}\n${result.stderr}`, { command, cwd })
          : null
        // Whether the stdout above is a middle cut of what the command printed. Said on the
        // result because a reader that records what this call DELIVERED cannot otherwise tell
        // a whole file from a holed one, and must not point at a holed output as "already
        // above" (xr-molecule-flash-m420: a clipped multi-file `cat` armed both a shell and a
        // read_file re-read hold on a helper whose middle never arrived).
        const stdoutTruncated = result.stdout.length > MAX_OUTPUT_SIZE
        // A run a budget stopped is NOT a run that ended: it reports `status: 'cut_at_budget'`,
        // never a 0 the pipeline produced, and names how far it got. Read from the command, the
        // output and the clock in one place (cut-run.ts) so every reader of a run's verdict reads
        // the same state (X1 xr-molecule-flash-m93: `timeout 280 hurl … | tail -60` came back
        // `exitCode: 0` after 284 s and four of thirteen files, and the executor re-sent it).
        const cut = commandCutRun(
          command,
          { exitCode: result.exitCode, stdout, stderr },
          elapsedMs,
          budgetSeconds,
          // Detection reads the RAW output: `truncateMiddle` keeps the head and the tail, and the
          // runner's announcement (`Running 139 tests using 1 worker`) is the first line a long run
          // prints — the one a size cap drops first. Only the counts and the tally come from here;
          // what the result quotes is still the sanitized, truncated text.
          `${result.stdout}\n${result.stderr}`,
        )
        if (cut) {
          // A probe that wrote its own script and then ran it is only readable NOW: the preflight
          // read a file that did not exist yet (m257's `fav-probe.mjs` was written in an earlier
          // turn, but a `cat > probe.mjs <<EOF … && node probe.mjs` is the same seam). Re-read it
          // before falling back to "run a smaller unit", which is advice about the wrong axis —
          // and would send a leaked handle to the background, where it hangs just the same.
          const cutBrowserProbe =
            inlineScript === null && !startsServerProgram(command) && !isSuiteRunCommand(command)
              ? await foregroundBrowserProbe(command, (path) => backend.readFile(path))
              : null
          if (cutBrowserProbe !== null) cut.browserProbe = cutBrowserProbe.variable
          const cutLead = cutRunSentence(cut)
          return {
            stdout,
            stderr,
            status: CUT_AT_BUDGET,
            exitCode: cut.exitCode,
            // The facts, so a reader that can also see the suite itself (its own `.hurl` file
            // count) says the same sentence with the total the output alone cannot give.
            cutRun: cut,
            error:
              (sleepNote ? `${sleepNote} ` : '') +
              (budgetNote ? `${budgetNote} ` : '') +
              `${cutLead} ` +
              // The tool's own budget stopping a run that printed nothing: keep the sentence that
              // says why the output is empty, since nothing else in the result can say it.
              (cut.stoppedBy === 'tool-budget'
                ? `The output above is everything it printed until then${
                    /\|\s*(tail|head)\b/.test(command)
                      ? ' — and a pipe through tail/head holds everything back until the command ends, so it printed nothing: run it without the pipe (use a line reporter and let the output stream)'
                      : ''
                  }. `
                : '') +
              (inlineScript !== null
                ? inlineScriptRunawaySentence(inlineScript, cut.seconds)
                : startsServerProgram(command)
                  ? SERVER_OVER_BUDGET_ADVICE
                  : cutBrowserProbe !== null
                    ? browserProbeOverBudgetAdvice(cutBrowserProbe)
                    : isSuiteRunCommand(command)
                      ? SUITE_OVER_BUDGET_ADVICE
                      : SPLIT_WORK_ADVICE),
            ...(runReport === null ? {} : { runReport }),
            ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
            ...(causes === null ? {} : { note: causes }),
          }
        }
        // A pipeline reports its LAST stage's code: `tsc | head` says 0 beside a printed type
        // error, and `tsc | head && tail missing.log` says 1 beside a clean check. Name the
        // stage the number came from (pipeline-exit-note.ts) — the field the executor trusts
        // most must not contradict the text it can read.
        const exitCodeNote = pipelineExitCodeNote(
          command,
          result.exitCode,
          `${result.stdout}\n${result.stderr}`,
        )
        return {
          stdout,
          stderr,
          exitCode: result.exitCode,
          ...(exitCodeNote === null ? {} : { exitCodeNote }),
          ...(peekedTask?.slice.trim() ? { outputSoFar: sanitizeOutput(peekedTask.slice) } : {}),
          ...suiteBudgetField(budget),
          ...finishedNotes(
            [sleepNote, ceilingNote, traced.change, requestScope.note, budgetNote, causes],
            causes,
          ),
          ...(runReport === null ? {} : { runReport }),
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
        }
      } catch (e: unknown) {
        return { error: `Command failed: ${(e as Error).message}` }
      }
    },

    async load_skill(input) {
      const name = input.name as string
      if (!name) return { error: 'Skill name is required.' }

      // Try direct path first (if name looks like a path)
      if (name.includes('/')) {
        const path = resolve(name)
        // Same workspace-confinement guard every other file-read tool enforces: a planted
        // symlink must not let load_skill read outside the workspace (no-op unless symlinkGuards).
        const symlinkErr = await checkSymlink(path)
        if (symlinkErr) return { error: symlinkErr }
        try {
          const content = await backend.readFile(path)
          return { name, path, content: sanitizeFileContent(content, path) }
        } catch (_error) {
          // File not present at the given path — fall through to the error return below
          return { error: `Skill not found at path: ${name}` }
        }
      }

      // Search standard skill directories
      const searchDirs = ['.agents/skills', '.claude/skills']
      for (const dir of searchDirs) {
        const skillPath = `${root}/${dir}/${name}/SKILL.md`
        // Skip (treat as not-found) any candidate whose realpath escapes the workspace via a
        // symlink — never read an out-of-workspace target.
        if (await checkSymlink(skillPath)) continue
        try {
          const content = await backend.readFile(skillPath)
          return {
            name,
            path: `${dir}/${name}/SKILL.md`,
            content: sanitizeFileContent(content, skillPath),
          }
        } catch (_error) {
          // Skill file not present in this directory — try the next candidate
          continue
        }
      }

      return {
        error: `Skill '${name}' not found. Searched .agents/skills/${name}/SKILL.md and .claude/skills/${name}/SKILL.md`,
      }
    },

    // The other half of run_in_background. A handle is only useful if the
    // executor has other work to do while the command runs; when it needs the
    // result to continue — a build before the tests, tests before "done" — it
    // has nothing to do but wait, and without this it waited by calling
    // `sleep 75; cat <log>` in exec_command, one round trip per poll, each at
    // the full context. Observed on X0 run x1 (2026-09-22): the first two
    // background builds were each followed by a sleep-and-cat call. Waiting
    // server-side costs no round trip and no context.
    async wait_for_task(input) {
      const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
      let recoveredCommand: string | undefined
      // An id another project launched is not this project's to wait on — its files are in that
      // project's sandbox, so a wait here would poll for an exit file that never appears, and its
      // wait time would count against that project's own stuck clock (xr-molecule-flash-m208
      // +12:00 waited ~5 min on m207's walk). Answered at once, before any per-task state is read.
      if (TASK_ID.test(taskId)) {
        const owned = await ownedTaskIds(backend, [taskId])
        if (owned && !owned.has(taskId)) {
          const recent = [...runByTask.keys()].slice(-64)
          const mine = (await ownedTaskIds(backend, recent)) ?? new Set<string>()
          const list = recent.filter((id) => mine.has(id)).reverse()
          return {
            taskId,
            status: 'unknown',
            note:
              `No background task \`${taskId}\` was started in this project — ` +
              (list.length
                ? `the ids this project launched are: ${list.map((id) => `\`${id}\``).join(', ')}.`
                : 'this project has launched no background task.'),
          }
        }
      }
      // Where a task writes its own output is process memory; the task is not.
      // An API process swapped mid-run (a release, a patch, a crash) leaves the
      // command running in the sandbox with nothing left that remembers the file
      // it redirects to — and then `wait_for_task` returns the task's near-empty
      // log as the command's whole result, which is the X1 flash-m48 loss all
      // over again (X1 flash-m63's +43:20 restart: the public walk's handle
      // outlived the process, its redirect target did not). The script the task
      // was started from is still on disk and carries the command, so read the
      // target back from there. The id is format-checked before any /tmp path is
      // built from it, exactly as the reads below are.
      if (
        !outputFileByTask.has(taskId) &&
        !outputFileProbed.has(taskId) &&
        /^mol-bg-[a-z0-9]+-[a-z0-9]+$/.test(taskId)
      ) {
        outputFileProbed.add(taskId)
        try {
          const script = await backend.readFile(`/tmp/${taskId}.sh`)
          recoveredCommand = script
          const target = outputRedirectTarget(script)
          // A relative target was written against the command's own cwd, which
          // the handle does not carry; the project root is where a background
          // command runs unless the caller passed one. An absolute target is
          // already resolved and stays as written.
          if (target) outputFileByTask.set(taskId, posix.resolve(root, target))
          // The launch's own shape outlives this process the same way its redirect target does:
          // a command that ended in `&` is still a launch acknowledgement, not a finished run.
          if (endsInBackground(script)) detachedByTask.add(taskId)
          // …and so does the machine report the launch wired (`playwright-report.ts`): its path is
          // the task's own id derived, and only a script that sets it to exactly that path is this
          // platform's own — a `PLAYWRIGHT_JSON_OUTPUT_FILE` the executor chose is theirs.
          const expectedReport = playwrightReportPathFor(taskId)
          if (!reportByTask.has(taskId) && commandWritesReportTo(script, expectedReport))
            reportByTask.set(taskId, expectedReport)
        } catch (_error) {
          // No script under that id: this process did not start the task, so
          // there is nothing to recover. The log stays the whole result.
        }
      }
      // Elapsed time and silence alone do not establish a failed task. Always honor an
      // explicit wait; use output and process state only to report what actually happened.
      const waitedBefore = waitedByTask.get(taskId) ?? 0
      const logBytes = async (): Promise<number | null> => {
        if (!/^mol-bg-[a-z0-9]+-[a-z0-9]+$/.test(taskId)) return null
        let r: { stdout: string } | null | undefined
        try {
          const own = outputFileByTask.get(taskId)
          r = await backend.run(
            `cat /tmp/${taskId}.log${own ? ` ${shellQuote(own)}` : ''} 2>/dev/null | wc -c`,
            { timeout: 5_000 },
          )
        } catch (_error) {
          // No answer about the log: treat the size as unknown, which keeps the
          // stuck verdict exactly as before.
          r = null
        }
        const n = Number.parseInt(r?.stdout?.trim() ?? '', 10)
        return Number.isFinite(n) ? n : null
      }
      // The id names files under /tmp; only an id this tool minted may be used
      // to read them, so a crafted id cannot turn this into a file reader.
      if (!/^mol-bg-[a-z0-9]+-[a-z0-9]+$/.test(taskId)) {
        return {
          error:
            'taskId must be the id a run_in_background command returned (it looks like ' +
            '`mol-bg-…`).',
        }
      }
      const log = `/tmp/${taskId}.log`
      // The file every note below must point the executor at: the one its own reads and
      // `outputSoFar` come from. A command that redirects its output (`> /tmp/pw-full.log`) leaves
      // the task log holding a word, so a grep composed against THAT prints nothing — xr-molecule-
      // flash-m173 (+17:07) obeyed the +12:18 note's `grep … /tmp/mol-bg-….log`, every grep
      // printed empty, and the whole mid-run diagnosis window was lost. The task's own wrapper log
      // stays `log` wherever something is read from both (the size probe and the slice do).
      const readLog = outputFileByTask.get(taskId) ?? log
      const exitFile = `/tmp/${taskId}.exit`
      // Leave the outer tool ceiling a margin so this returns a result rather
      // than being killed by it.
      const ceiling = waitCeilingMs
      const requested = Number(input.timeout)
      const budgetMs =
        Number.isFinite(requested) && requested > 0 ? Math.min(requested, ceiling) : ceiling
      const startedAt = Date.now()
      // A task whose command ended in `&` writes its exit file the moment it launches, with the
      // launch's own status: that code is an acknowledgement, never the run's verdict, and its end
      // is read from its own output by {@link taskEndState} instead.
      const detachedRun = detachedByTask.has(taskId)
      const readExit = async (): Promise<number | null> => {
        if (detachedRun) return null
        try {
          // A file that is there but holds no number yet is the launcher's truncate-then-write
          // instant, not a verdict — the next tick reads the code (see {@link exitCodeIn}).
          return exitCodeIn(await backend.readFile(exitFile))
        } catch (_error) {
          // No exit file yet — the command is still running. Not an error.
          return null
        }
      }
      // A running SUITE whose failures repeat one cause is named at the third of them. The run
      // would otherwise spend its whole clock proving that cause, and the executor only learns it
      // from the finished log: X1 flash-m76 waited out 4.0 minutes of 15 tests where every
      // failure was the same `TimeoutError: page.waitForURL` from one missing `navigate('/')`,
      // and then fixed it in 51 s. The task is NOT stopped — the executor is handed the cause and
      // decides, and the note tells it to let the run finish because the run's other causes only
      // surface in it (X1 flash-m83 stopped eight runs at their first repeating cause and never
      // finished one).
      //
      // WHAT ENDS THIS WAIT is the whole of the executor's next move, so only ONE finding does:
      // `earlyReturnCause` — a PROVEN cause (an error repeating verbatim, never a shared duration)
      // that is failing the WHOLE run (every failure the log names, across `UNIVERSAL_CAUSE_FILES`
      // files or more, with nothing passing since the first). Anything else is a LEAD: the wait
      // keeps going to the caller's own timeout, and the finding is attached to the result of this
      // wait as a note. X1 xr-molecule-flash-m99 (2026-10-16) was cut short twice by a status that
      // returned early on three tests sharing the suite's own `timeout: 15_000` — a signature the
      // note it printed called "a lead, not a cause" — and read the early return as "stop waiting,
      // edit now", voiding a run that was still walking both times (the second wait, 224 s of a
      // 280 s budget, ended with nothing at all).
      // How this run was started, so the note can hand over the re-run to send once it ends
      // instead of one for now — the platform refuses a second run against the same app and
      // database while this one walks (xr-molecule-flash-m89: the +19:59 note named a re-run
      // and its overlap hold refused that exact run 23 s later) — and so a run narrowed to a
      // file or two is judged against what it selected (xr-molecule-flash-m119 +42:08). Read
      // BEFORE the loop: the running answers below are built after it closes and still need it.
      let taskRecord = runByTask.get(taskId)
      // Recovery knows the script, not the original cwd. Keep existing rerun hints unknown.
      let started =
        taskRecord?.cwd === undefined
          ? undefined
          : { command: logicalCommandText(taskRecord.command), cwd: taskRecord.cwd }
      const executedCommand = taskRecord?.command ?? recoveredCommand ?? ''
      if (!taskRecord && commandPlan(executedCommand)) {
        taskRecord = { command: executedCommand }
        runByTask.set(taskId, taskRecord)
      }
      let diagnosticTarget: string | null = null
      try {
        const target = config?.yieldOnFirstFailureFor?.(taskId)
        if (target) {
          const url = new URL(target)
          if (url.protocol === 'https:' || url.protocol === 'http:')
            diagnosticTarget = url.host.toLowerCase()
        }
      } catch (_error) {
        // Unknown consumer history/target does not change an ordinary wait.
      }
      let midRunNote: string | null = null
      let lastCauseLookAt = startedAt - repeatingCauseLookMs()
      let lastEndLookAt = startedAt - TASK_END_LOOK_MS
      let lastDiskLookAt = startedAt - TASK_DISK_LOOK_MS
      let latestDisk: TaskRootDiskFacts | null = null
      let endedWithoutCode = false
      const haltForLowDisk = async (
        disk: TaskRootDiskFacts,
      ): Promise<{
        taskId: string
        status: 'stopped'
        haltedReason: 'low_disk'
        waitedMs: number
        disk: TaskRootDiskFacts
        outputSoFar?: string
        note: string
      }> => {
        const stopCmd = await taskStopCommand(backend, taskId)
        await backend.run(stopCmd, { timeout: 10_000 }).catch((_error: unknown) => {
          // Best-effort process stop; still return the low-disk halt verdict to the caller.
          return undefined
        })
        const own = outputFileByTask.get(taskId)
        let haltedSoFar = ''
        try {
          const r = await backend.run(runningOutputSliceCommand(log, own), { timeout: 5_000 })
          haltedSoFar = r.stdout ?? ''
        } catch (_error) {
          // Best-effort tail capture on auto-halt.
        }
        const haltMs = Date.now() - startedAt
        waitedByTask.set(taskId, waitedBefore + haltMs)
        return {
          taskId,
          status: 'stopped',
          haltedReason: 'low_disk',
          waitedMs: haltMs,
          disk,
          ...(haltedSoFar.trim() ? { outputSoFar: sanitizeOutput(haltedSoFar) } : {}),
          note:
            `Stopped background task ${taskId} automatically because the sandbox root disk reached ` +
            `${disk.usedPercent}% full (${disk.freeMB} MB free of ${disk.totalMB} MB) before hitting ENOSPC. ` +
            `Do not restart the same full write or import inside this dev sandbox. Free space or trim the dataset ` +
            `(for example, sample in dev or run full bulk imports against a deployed database with sufficient storage). ` +
            `Log path: ${readLog}.`,
        }
      }
      let exitCode = await readExit()
      while (exitCode === null && Date.now() - startedAt < budgetMs) {
        await new Promise((r) =>
          setTimeout(r, Math.min(TASK_POLL_MS, budgetMs - (Date.now() - startedAt))),
        )
        exitCode = await readExit()
        // The exit file is read first, so a run that finishes between two looks still returns
        // its real result instead of a note about it.
        if (exitCode !== null) break
        // A missing exit file is not "running": the launcher writes that file from its wrapper,
        // and a command that backgrounds its real work leaves it missing after the run is over.
        // The same end test the sleep peek uses answers here, before a cause look can `continue`
        // past it — m182 (+30:25) waited 281 s on a walk that had ended in 20 s.
        if (Date.now() - lastEndLookAt >= TASK_END_LOOK_MS) {
          lastEndLookAt = Date.now()
          const state = await taskEndState(backend, taskId)
          if (state.ended) {
            exitCode = state.exitCode
            endedWithoutCode = state.exitCode === null
            break
          }
        }
        if (Date.now() - lastDiskLookAt >= TASK_DISK_LOOK_MS) {
          lastDiskLookAt = Date.now()
          const probedDisk = await readTaskRootDisk(backend)
          if (probedDisk) {
            latestDisk = probedDisk
            if (isTaskDiskCritical(probedDisk)) {
              exitCode = await readExit()
              if (exitCode !== null) break
              return await haltForLowDisk(probedDisk)
            }
          }
        }
        if (Date.now() - lastCauseLookAt < repeatingCauseLookMs()) continue
        lastCauseLookAt = Date.now()
        let causeLog: string
        try {
          const r = await backend.run(
            runningCauseCommand(log, outputFileByTask.get(taskId), executedCommand),
            {
              timeout: 10_000,
            },
          )
          causeLog = r.stdout ?? ''
        } catch (_error) {
          // No look at the log this tick; the next one asks again.
          continue
        }
        const step = commandStepView(executedCommand, causeLog)
        causeLog = step.output
        const stepIdentity = step.stepKey ?? step.command
        const previousStep = diagnosticStepByTask.get(taskId)
        if (previousStep !== undefined && previousStep !== stepIdentity) {
          repeatingCauseNoted.delete(taskId)
          midRunLeadNoted.delete(taskId)
          inlineFailuresByTask.delete(taskId)
          midRunNote = null
          taskRecord?.diagnosticCauses?.clear()
        }
        diagnosticStepByTask.set(taskId, stepIdentity)
        started =
          step.command && (taskRecord?.cwd !== undefined || commandPlan(executedCommand))
            ? { command: step.command, cwd: taskRecord?.cwd ?? root }
            : undefined
        if ((commandPlan(executedCommand) && !step.command) || repeatingCauseNoted.has(taskId))
          continue
        const runTarget = suiteCommandTarget(step.command)
        // An explicitly retry-free local diagnostic also has a definite failure
        // on its first attempt. Return the evidence promptly without stopping
        // the run or telling the caller to edit the mutable tree underneath it.
        // Short status polls already return promptly with the full progress
        // note. Only interrupt a long local wait for this new diagnostic.
        const localDiagnostic =
          budgetMs > 30_000 && runTarget === 'local' && namesNoRetries(step.command)
        const yieldDiagnostic =
          isSuiteRunCommand(step.command) &&
          (localDiagnostic ||
            (diagnosticTarget !== null && runTarget !== 'local' && runTarget === diagnosticTarget))
        if (yieldDiagnostic && !taskRecord) {
          taskRecord = { command: executedCommand }
          runByTask.set(taskId, taskRecord)
        }
        // The log is the evidence for what the wait may promise about it: a failure's own body
        // printed under a `✘` row means the run writes each failure's report as that test fails
        // (see inlineFailuresByTask).
        if (!inlineFailuresByTask.has(taskId) && logShowsInlineFailureBodies(causeLog))
          inlineFailuresByTask.add(taskId)
        const found = repeatingFailure(causeLog)
        // The page-renders-nothing cause needs no repeated signature: every spec waits for its
        // own first element, so the failures differ while the cause does not (m141).
        const universal = step.complete ? universalCause(causeLog, found, step.command) : null
        // The ONE predicate behind this decision and `repeatingFailureNote`'s wording, so the two
        // cannot come to different verdicts.
        const stopCause = earlyReturnCause(found, universal)
        if (stopCause) {
          // The note's rows and re-run hint are about the failures the cause covers; an
          // empty-page cause carries its own list, and a run with no repeated signature has no
          // other one.
          const noted: RepeatingFailure = found ?? {
            count: stopCause.count,
            message: null,
            seconds: null,
            tests: stopCause.tests ?? [],
          }
          // …and only now is the pid walk paid for.
          repeatingCauseNoted.add(taskId)
          const earlyMs = Date.now() - startedAt
          waitedByTask.set(taskId, waitedBefore + earlyMs)
          return {
            taskId,
            status: 'repeating_failure',
            waitedMs: earlyMs,
            note: repeatingFailureNote(noted, {
              taskId,
              log: readLog,
              stop: await taskStopCommand(backend, taskId),
              universal: stopCause,
              ...(started ? { run: started } : {}),
            }),
          }
        }
        const finalCauses: string[] = []
        if (yieldDiagnostic)
          logShowsInlineFailureBodies(causeLog, excludedTestTitles?.() ?? [], {
            finalOnly: true,
            noRetries: namesNoRetries(step.command),
            // A deployed whole-test timeout needs a same-target check after collection. It
            // cannot by itself tell the builder which app code to repair during the walk.
            excludeTestBudget: !localDiagnostic,
            onCause: (cause) => finalCauses.push(cause),
          })
        const earlierCauses = taskRecord?.diagnosticCauses
        if (taskRecord && finalCauses.some((cause) => !earlierCauses?.has(cause))) {
          // Completion during the log read still wins over a progress return.
          exitCode = await readExit()
          if (exitCode !== null) break
          // Another wait can deliver a cause while this sandbox read is pending.
          const seen = (taskRecord.diagnosticCauses ??= new Set())
          const fresh = finalCauses.filter((cause) => !seen.has(cause))
          if (fresh.length === 0) continue
          for (const cause of fresh) seen.add(cause)
          const earlyMs = Date.now() - startedAt
          waitedByTask.set(taskId, waitedBefore + earlyMs)
          return {
            taskId,
            status: 'running',
            waitedMs: earlyMs,
            outputSoFar: sanitizeOutput(truncateMiddle(causeLog, MAX_OUTPUT_SIZE)),
            newFailureCauses: fresh.map((cause) => sanitizeOutput(cause)),
            // This yield fires only on a FINAL failure (the `finalOnly` read above), so the
            // deployed run it belongs to can no longer pass and a local edit cannot void a green
            // proof. Keep discovering causes during the repair, then replace the failed build:
            // waiting after its known causes were fixed cost l1671 another 295 s without learning
            // another cause. Deployment replacement is owned by the host: it retires only its
            // own proofs, and preserves user-started runs and other targets.
            note: localDiagnostic
              ? 'A test in this local diagnostic has failed on its final attempt. This is partial ' +
                'output, not a completed result; the task is still running against mutable local source. ' +
                'While it runs, editing app/src or api/src now changes the code the run is testing, and its result no longer counts. ' +
                'Read the failure and plan its fix now. Before editing app source, either collect the ' +
                'completed run with `wait_for_task`, or stop this diagnostic and collect its stopped ' +
                `result: \`exec_command: ${await taskStopCommand(backend, taskId)}\`. ` +
                'A stopped diagnostic is not a passing suite proof. Do not start another test run ' +
                'against this app until this task ends.' +
                (found
                  ? '\n' +
                    repeatingFailureNote(found, {
                      taskId,
                      log: readLog,
                      stop: '',
                      universal: null,
                      ...(started ? { run: started } : {}),
                      editsInvalidateRun: true,
                    })
                  : '')
              : 'A test in this run has failed on its final attempt, so this deployed run will not ' +
                'pass. This is partial log output, not a completed result: leave the task running while you fix ' +
                'and collect any new causes it exposes. Local edits do not change this deployed ' +
                'build, so start on this failure now: read the failing spec and the code it drives, ' +
                'and fix it while the run keeps walking. Once every known cause is fixed, deploy now. ' +
                'When a newer deployment of this project lands, the platform stops its own superseded proof, ' +
                'keeps its results as diagnosis, and starts the new proof. Collect the platform-started task with `wait_for_task`; ' +
                'do not stop it or start its replacement by hand. A user-started run or a run against another host is left running; ' +
                'collect that run before starting another browser walk. Do not start a second test run while this task is running. ' +
                'Its remaining tests stay unmeasured; hand-back still requires the full supplied suite against the new deployed build to pass with its own settings.',
          }
        }
        // A lead: this wait goes on, and the finding rides its result as a note — the executor has
        // to keep waiting for the run's own result, so it must not be told one in the status. The
        // look keeps running for the same reason: an app that goes down mid-run turns a shared
        // duration into a proven whole-run cause, and that one is worth returning early for.
        // Without a repeated signature there is no lead to note (the empty-page cause above is
        // the only reading that needs none).
        if (!found) continue
        if (!midRunLeadNoted.has(taskId) || midRunNote !== null) {
          // Emit the lead once per task, but refresh this wait's pending note as its log grows.
          // Otherwise a long wait reports its first three failures even after many more repeat.
          midRunLeadNoted.add(taskId)
          // A run against the sandbox's own app is changed by an edit while it walks — the two
          // instructions the note and the wait's own sentence give must agree (xr-molecule-flash-
          // m122 +19:00: one result said editing app/src "changes the code the run is testing" and
          // "Start fixing it now"). The target is read off the command the task was started with.
          const editsInvalidateRun =
            started === undefined || suiteCommandTarget(started.command) === 'local'
          midRunNote = repeatingFailureNote(found, {
            taskId,
            log: readLog,
            stop: '',
            universal: null,
            ...(started ? { run: started } : {}),
            ...(editsInvalidateRun ? { editsInvalidateRun: true } : {}),
          })
        }
      }
      const waitedMs = Date.now() - startedAt
      waitedByTask.set(taskId, waitedBefore + waitedMs)
      // A task the end test found over with no exit code is FINISHED, not still walking: its
      // result is read below from its own output. Only a task still alive (or a sandbox that
      // could not answer) reaches the running/stuck answers.
      if (exitCode === null && !endedWithoutCode) {
        if (!latestDisk) {
          latestDisk = await readTaskRootDisk(backend)
        }
        if (latestDisk && isTaskDiskCritical(latestDisk)) {
          exitCode = await readExit()
          if (exitCode === null) {
            return await haltForLowDisk(latestDisk)
          }
        }
      }
      if (exitCode === null && !endedWithoutCode) {
        const diskField = latestDisk ? { disk: latestDisk } : {}
        const diskWarning = taskDiskWarningSuffix(latestDisk)
        const grownTo = await logBytes()
        const lastSize = logBytesByTask.get(taskId)
        if (grownTo !== null) logBytesByTask.set(taskId, grownTo)
        // Evidence of liveness, read the same way by every answer below: a log
        // that grew during THIS wait means the command is working. On the first
        // wait any output at all counts (there is no earlier size to compare).
        const stillWriting =
          grownTo !== null && (lastSize === undefined ? grownTo > 0 : grownTo > lastSize)
        // The log's own slice, read ONCE for whichever answer follows: it is what
        // the progress sentence is built from, and a wait that showed nothing was
        // waited blind (X1 flash-m50: 4m42s across two waits on an 11-minute run).
        // The slice leads with the failure lines, not the last bytes — a suite's
        // tail is its progress lines (X1 flash-m61: the last 3 000 bytes of a
        // 139-test walk were the skip list).
        const own = outputFileByTask.get(taskId)
        let soFar = ''
        try {
          const r = await backend.run(runningOutputSliceCommand(log, own), { timeout: 5_000 })
          soFar = r.stdout ?? ''
        } catch (_error) {
          // No slice: the notes still say how to peek, and the task id still
          // carries how long the command has been running.
        }
        // The slice is the log's own text, so it answers what the note may promise: a body under
        // a `✘` row means this run prints each failure's report as that test fails (see
        // inlineFailuresByTask). Read here as well as in the cause look, because a wait shorter
        // than the look's interval never takes one.
        if (!inlineFailuresByTask.has(taskId) && logShowsInlineFailureBodies(soFar))
          inlineFailuresByTask.add(taskId)
        // ONE sentence of facts, each said once, then what to do next: the lead
        // this branch used to write ("Still running after 342s of waiting, and its
        // output is still growing (71839 bytes) — slow, not stuck") restated the
        // elapsed time and the growth clause these clauses already hold — the same
        // sentence, twice (X1 flash-m87 §+47:20).
        const progress = runningNote(
          waitProgressClauses({
            taskId,
            slice: soFar,
            stillWriting,
            bytes: grownTo,
            ceilingMs: ceiling,
            waitedMs: waitedBefore + waitedMs,
            observationMs: Math.min(budgetMs, waitedMs),
          }),
        )
        const sliceField = soFar.trim() ? { outputSoFar: sanitizeOutput(soFar) } : {}
        // Report observed mid-run diagnostics without changing the requested task lifecycle.
        const midRun = midRunNote ? ` ${midRunNote}` : ''
        const hasTestRunnerSignals =
          inlineFailuresByTask.has(taskId) ||
          Boolean(midRunNote) ||
          TEST_RUNNER_LOG_RE.test(soFar) ||
          FINISHED_TALLY.test(soFar)
        const nonTestCommand = isNonTestBackgroundCommand(started?.command) && !hasTestRunnerSignals
        const taskStart = taskStartedAt(taskId)
        const elapsedSinceStart =
          taskStart !== null ? Math.max(0, Date.now() - taskStart) : waitedBefore + waitedMs

        if (nonTestCommand) {
          if (stillWriting && waitedBefore + waitedMs >= stuckAfterMs()) {
            waitedByTask.set(taskId, 0)
          }
          const longRunningNote =
            elapsedSinceStart >= NON_TEST_LONG_RUN_MS
              ? ` This background command has been running for over 5 minutes and is still making progress. Instead of polling in a loop, report the current progress and log path (${readLog}) to the user and ask whether to keep waiting, limit or sample the run, or stop it.`
              : ` Call wait_for_task again to keep waiting, or read ${readLog} for full output.`
          return {
            taskId,
            status: 'running',
            waitedMs,
            ...diskField,
            ...sliceField,
            note: `${progress}${longRunningNote}${diskWarning}${midRun}`,
          }
        }

        if (stillWriting && waitedBefore + waitedMs >= stuckAfterMs()) {
          waitedByTask.set(taskId, 0)
          return {
            taskId,
            status: 'running',
            waitedMs,
            ...diskField,
            ...sliceField,
            note:
              `${progress}` +
              ` Call wait_for_task again to keep waiting. It returns the moment the ` +
              `command ends and reports the failures as they appear.` +
              `${diskWarning}${midRun}`,
          }
        }

        return {
          taskId,
          status: 'running',
          waitedMs,
          ...diskField,
          ...sliceField,
          // No "Still running after Ns" lead here either: the clauses already say
          // how long it has been running, and the lead said it a second time in
          // the other format (X1 flash-m87 §+47:20).
          note:
            `${progress}` +
            (` Call wait_for_task again to ` +
              `keep waiting — its result carries the log output. ` +
              (soFar.trim()
                ? `outputSoFar is the failure lines so far (up to ${RUNNING_FAILURE_LINES}) and then the end of ` +
                  `the log, not the whole run — \`grep -n '✘' ${readLog} | head -40\` lists every failure, ` +
                  `\`grep -n -A 20 '<test name>' ${readLog}\` reads one failure's error: ` +
                  // The promise is made only when the launch actually set the inline switch
                  // (inlineFailuresByTask). A run whose shape withheld it prints each failure's
                  // error in the end-of-run summary alone, and telling the model to grep under
                  // the ✘ row sent it through greps that could not match (xr-molecule-flash-m173
                  // +17:07, +39:14 — the m99 class, recurring).
                  (inlineFailuresByTask.has(taskId)
                    ? `this run writes each failure's own report into the log as that test fails, ` +
                      `right under its ✘ line, not only in the summary at the end. `
                    : `this run prints each failure's error only in the summary at the end; until ` +
                      `then the ✘ rows are all there is. `)
                : `Nothing has been printed yet — \`grep -n '✘' ${readLog} | head -40\` lists failures as they appear. `) +
              // What an edit does to this run depends on what the run MEASURES: the sandbox's own
              // app is re-served from app/src as it is edited, so the run's result stops counting; a
              // run against the deployed build is untouched by a local edit, and the executor can
              // spend the rest of the run fixing (xr-molecule-flash-m122 +19:00: a deployed run was
              // told editing changes what it tests, then handed "Start fixing it now" in the same
              // result — it waited out 1 min 11 s of free fixing time).
              (started !== undefined && suiteCommandTarget(started.command) !== 'local'
                ? `Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or api/src now does not change what it tests — fix the causes it has already named while it walks, run nothing against the app until it ends, then deploy once.`
                : `Meanwhile do work that leaves the code under test alone (read the failures so far, plan the fixes): editing app/src or api/src now changes the code the run is testing, and its result no longer counts.`)) +
            `${diskWarning}${midRun}`,
        }
      }
      let output: string
      try {
        output = await backend.readFile(log)
      } catch (_error) {
        // The command finished but wrote nothing (or the log was removed);
        // an empty output with a real exit code is still a result.
        output = ''
      }
      // A command that wrote its output to its own file (`> /tmp/e2e.log`) left the task log
      // holding a word: read that file too, so the result (and every note built on it) has the
      // run's output (X1 flash-m48: 60 passed / 14 failed, and the notes saw "started").
      const ownFile = outputFileByTask.get(taskId)
      if (ownFile && output.trim().length < 2000) {
        try {
          const ownText = await backend.readFile(ownFile)
          if (ownText.trim()) output = `${output.trim() ? `${output.trimEnd()}\n` : ''}${ownText}`
        } catch (_error) {
          // The file is gone or unreadable: the task log is the whole result, as before.
        }
      }
      // Every cause a finished run found, one line each, so ONE round of fixes covers all of
      // them. A Playwright report prints its failures in sequence with nothing saying which of
      // them share a cause, so a run's other causes are read only by reading every failure: X1
      // flash-m83 (2026-10-16) spent three deploys (6.7 minutes) each fixing a single cause, and
      // the second and third were found by runs stopped before they walked the rest. Null for
      // anything that is not a run with failures in it.
      // How this run was started, so the note can hand over the narrowed re-run of exactly its
      // failing tests instead of leaving the executor to re-run the whole suite (xr-molecule-
      // flash-m101 +12:13: 139 tests, ~4 minutes, to check two fixes).
      const record = runByTask.get(taskId)
      const run =
        record?.cwd === undefined
          ? undefined
          : { command: logicalCommandText(record.command), cwd: record.cwd }
      // The standard machine report this launch wired, when it did (`reportByTask`). Read once per
      // finished wait: it is the runner's own record of each failing test's identity and of the
      // artifacts saved for that test, so a diagnosis can stop reconstructing them from the log.
      // A launch that carried no report path attaches nothing here — there is nothing honest to
      // say about a run that was never asked to write one.
      const reportPath = reportByTask.get(taskId)
      const runReport =
        reportPath === undefined
          ? null
          : await readPlaywrightRunReport(backend, reportPath, sanitizeOutput)
      // What the REQUEST requires of this suite and the run left out: the narrowed re-run below
      // is composed from the run's own command, so without these it would measure the same wrong
      // configuration again (m182: the request names `TEST_MODE=fullstack`, the run and its
      // re-run both omitted it, and the walk measured the `spa` suite). The consumer's reading,
      // asked once per finished run; a failure to read answers "nothing required".
      // The tests the request excludes are not causes to fix, and the re-run below inverts them
      // out — a result must never ask the executor to fix a test it also says does not count.
      // The log's own path rides along so a recap that leaves causes out can hand over the ONE
      // grep that prints their bodies: the stdout above is cut in the middle, so the log is where
      // they still are whole.
      const causes = await finishedFailureCauses(
        output,
        run ? { ...run, log: ownFile ?? log } : undefined,
      )
      // A backgrounded run is under no tool budget, and the exit file hands back the PIPELINE's
      // code — so a suite killed at a `timeout 280` the command carried behind a `| tail` reports
      // 0 here too. The run's start is in its own id ({@link taskStartedAt}), so the bound it used
      // is readable without new state: say stopped, and never hand the pipeline's 0 back as the
      // run's (X1 xr-molecule-flash-m93 re-sent that run three times).
      const startedAtMs = taskStartedAt(taskId)
      const cut =
        run && startedAtMs !== null
          ? commandCutRun(
              run.command,
              { exitCode, stdout: output, stderr: '' },
              Date.now() - startedAtMs,
              0,
              // Same reason as the foreground path: the log is raw here, and the returned stdout
              // below is the truncated copy — detection must not read that copy.
              output,
            )
          : null
      if (cut) {
        return {
          taskId,
          status: CUT_AT_BUDGET,
          exitCode: cut.exitCode,
          waitedMs,
          cutRun: cut,
          ...finishedNotes([cutRunSentence(cut), causes], causes),
          stdout: sanitizeOutput(truncateMiddle(output, MAX_OUTPUT_SIZE)),
          ...(output.length > MAX_OUTPUT_SIZE ? { truncated: true, fullOutput: log } : {}),
          ...(runReport === null ? {} : { runReport }),
        }
      }
      // Same shaping as a foreground exec result, so the executor reads both
      // the same way. The exit file holds the PIPELINE's code: when a stage this rewrite could not
      // prove is output-only still follows the suite runner (`| tee run.log`), that code is the
      // filter's — report none and let the log's tally decide (m101 +25:54). The note says this
      // only when the parse found such a stage (m105 +08:12).
      const placement = run
        ? suiteRunPipelinePlacement(run.command)
        : { piped: false, unplaced: false }
      const reported = suiteRunExitCode(exitCode, output, placement.piped)
      // A run that ended with no code at all is not a filtered pipeline: the sentence below says
      // where its result came from, and claiming a stage after the runner would contradict it.
      const noCodeNote = endedWithoutCode ? null : suiteExitCodeNote(placement, reported)
      // The task ended and no exit file recorded a verdict: say so, and say where the result came
      // from, so the executor reads it instead of waiting on a handle that can never answer.
      const endedNote = endedWithoutCode
        ? 'It ended without writing an exit code — its process is gone' +
          (ownFile ? `, and its own output (${ownFile}) is the result below` : '') +
          '. Read that result; do not wait on this task again.'
        : null
      // A FINISHED result says so, even when the code it would report is withheld: a filtered
      // pipeline's code is not the run's verdict ({@link FILTERED_EXIT_NOTE}), so `exitCode` alone
      // cannot tell a caller this is the delivered result rather than a progress return — and a
      // caller that tracks background tasks would hand the same result back as fresh news later.
      return {
        taskId,
        status: 'completed',
        exitCode: reported,
        waitedMs,
        ...finishedNotes([causes, noCodeNote, endedNote], causes),
        stdout: sanitizeOutput(truncateMiddle(output, MAX_OUTPUT_SIZE)),
        ...(output.length > MAX_OUTPUT_SIZE ? { truncated: true, fullOutput: log } : {}),
        ...(runReport === null ? {} : { runReport }),
      }
    },

    async save_plan(input) {
      const name = input.name as string
      // The schema field is `content`, but a weak executor frequently sends the plan under
      // `body`/`plan`/`markdown` instead. Reading only `content` then left it undefined, and
      // the checklist regex below (run on "undefined") failed — so a perfectly valid
      // checklist got the "not a checklist" error, the model kept "fixing" the FORMAT (never
      // the real problem, the field name), and the whole plan phase looped for turns. Accept
      // the common aliases so a field-name slip is not misdiagnosed as a format error.
      const content = (input.content ??
        input.body ??
        input.plan ??
        input.markdown ??
        input.text) as string
      // Decisions are structured data beside the human Markdown. Return them so the
      // conversation can preserve the approved decisions even if a long tool input is folded.
      const packages = Array.isArray(input.packages) ? input.packages : []

      // Genuinely empty content (wrong/missing field) — name the fix, don't blame the format.
      if (typeof content !== 'string' || content.trim() === '') {
        return {
          error:
            'save_plan received no plan text. Put the full markdown plan in the `content` field — ' +
            'a checklist with every actionable step as a `- [ ]` checkbox.',
        }
      }

      // The plan is executed step-by-step with each step checked off in the file as it
      // completes, so it must be a checklist — reject prose-only plans and let the
      // model resend the same plan reformatted with checkboxes.
      if (!/^\s*[-*] \[[ xX]\]/m.test(content)) {
        return {
          error:
            'Plan rejected: it must be a markdown checklist. Resend the SAME plan with every actionable step as a `- [ ]` checkbox line (grouped under short headings) so each step can be marked `- [x]` as it is completed.',
        }
      }

      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 60)
      const date = new Date().toISOString().split('T')[0]
      const plansDir = `${root}/.agents/plans`

      try {
        await backend.run(`mkdir -p ${shellQuote(plansDir)}`)

        // Find next sequence number
        let nextNum = 1
        try {
          const entries = await backend.readDir(plansDir)
          for (const e of entries) {
            const m = e.name.match(/^(\d+)-/)
            if (m) nextNum = Math.max(nextNum, parseInt(m[1]) + 1)
          }
        } catch (_error) {
          /* plans dir may not exist yet — start sequence at 1 */
        }

        const filename = `${String(nextNum).padStart(2, '0')}-${slug}-${date}.md`
        const planPath = `${plansDir}/${filename}`
        await backend.writeFile(planPath, content)
        return { path: planPath, ok: true, content, name, packages }
      } catch (e: unknown) {
        return { error: `Failed to save plan: ${(e as Error).message}` }
      }
    },
  }

  // ── Assembly ───────────────────────────────────────────────────

  const allTools: AITool[] = []

  for (const [name, schema] of Object.entries(TOOL_SCHEMAS)) {
    // Filter by include/exclude
    if (include && !include.includes(name)) continue
    if (exclude?.includes(name)) continue

    const impl = toolImpls[name]
    if (!impl) continue

    allTools.push({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      // Every tool goes through the same guard: parameter aliases are moved onto
      // the declared names, a missing required one returns a model-actionable
      // error instead of reaching a handler as `undefined`, and a handler that
      // throws returns an error rather than a bare internal message. See
      // input-normalizer.ts for why (X0 R83: `{ cmd }` instead of
      // `{ command }` crashed exec_command and the executor stopped verifying).
      execute: guardToolExecute(
        schema,
        impl as (input: Record<string, unknown>) => Promise<unknown>,
      ),
    })
  }

  const wantWriteFiles =
    !exclude?.includes('write_files') &&
    (Boolean(config?.multiFileTools) || Boolean(include?.includes('write_files')))
  const wantEditFiles =
    !exclude?.includes('edit_files') &&
    (Boolean(config?.multiFileTools) || Boolean(include?.includes('edit_files')))
  if (wantWriteFiles || wantEditFiles) {
    const wrappedWrite =
      allTools.find((t) => t.name === 'write_file') ??
      (wantWriteFiles
        ? {
            execute: guardToolExecute(
              TOOL_SCHEMAS.write_file,
              toolImpls.write_file as (input: Record<string, unknown>) => Promise<unknown>,
            ),
          }
        : undefined)
    const wrappedEdit =
      allTools.find((t) => t.name === 'edit_file') ??
      (wantEditFiles
        ? {
            execute: guardToolExecute(
              TOOL_SCHEMAS.edit_file,
              toolImpls.edit_file as (input: Record<string, unknown>) => Promise<unknown>,
            ),
          }
        : undefined)
    allTools.push(
      ...createMultiFileTools({
        ...(wantWriteFiles && wrappedWrite ? { writeFile: wrappedWrite } : {}),
        ...(wantEditFiles && wrappedEdit ? { editFile: wrappedEdit } : {}),
        projectRoot: root,
      }),
    )
  }

  return allTools
}
