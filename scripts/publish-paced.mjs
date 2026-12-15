#!/usr/bin/env node
/**
 * Paced, resumable publisher for the `@molecule/*` fleet.
 *
 * WHY THIS EXISTS: `changeset publish` fires every unpublished package at the
 * registry as fast as it can. At 903 packages that earns a sustained E429 — on
 * 2026-08-04 it got 501 through and then failed the remaining 402.
 *
 * DO NOT REINTRODUCE BACKOFF-AND-RETRY. The first version of this script waited
 * and retried on 429, which seemed obviously right and was exactly wrong. npm
 * support, 2026-08-04:
 *
 *   "Continued retries, even with backoff, can keep re-triggering the limiter."
 *   "We are not able to manually raise, reset, or lift npm publish rate limits;
 *    the limiter clears automatically after a cooldown window."
 *
 * Retrying does not ride the throttle out, it sustains it: with 10-minute backoff
 * the fleet managed ~80 packages in 8 hours and the troughs kept lengthening. The
 * only thing that clears it is a genuine pause with ZERO publish attempts.
 *
 * Properties that matter:
 *  - RESUMABLE. It asks the REGISTRY what already exists rather than trusting a
 *    local list, so re-running after any failure is safe and never republishes.
 *    An "already exists" response counts as success, not an error.
 *  - ABORTS ON 429. One rate-limit response stops the whole run immediately. The
 *    limiter is account-wide, so continuing to the next package only fails again
 *    and extends the cooldown.
 *  - NO HIDDEN RETRIES. `--fetch-retries=0` disables npm's internal retry loop,
 *    which otherwise burns ~70s per failure and re-triggers the limiter unseen.
 *  - BATCHABLE. `--limit` publishes N and stops, which is what npm support asks
 *    for after a cooldown: small batches, single-threaded, generous spacing.
 *  - CONFIRMED, NOT MERELY ACKNOWLEDGED. `npm publish` answers the PUT before the
 *    registry serves the version, so an ACK alone must never let a dependent
 *    require it. `publishedThisRun` holds only versions a registry read has seen
 *    served; an acknowledged version the registry does not serve yet is kept in
 *    `awaitingPublication`. No upload waits for its own propagation. A dependent
 *    that needs an unserved version moves to the END of the queue once, so the
 *    rest of the queue publishes while the registry catches up; when it comes
 *    round it waits for that version, at most SERVE_WAIT_MS from its ACK, and only
 *    then is blocked with `publication-pending` (not a requirement hold) for a
 *    re-dispatch to resume. The release's bounded propagation check owns the
 *    eventual-served verdict.
 *
 * Usage:
 *   node scripts/publish-paced.mjs --limit 1              # first probe after a cooldown
 *   node scripts/publish-paced.mjs --limit 25 --delay 20  # a batch
 *   node scripts/publish-paced.mjs --dry-run              # list what WOULD publish
 */
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { assertPackComplete } from './lib/assert-pack-complete.mjs'
import {
  HELD_CHANGESETS_FILE,
  parseHeldRecord,
  withoutHeldPackages,
} from './lib/held-changesets.mjs'
import {
  exactMoleculeDeps,
  missingDependency,
  publicationPlan,
  requiredMoleculePeers,
  requiredPeerCycles,
} from './lib/publish-order.mjs'
import {
  envPublishBurstCount,
  envPublishBurstDelaySeconds,
  envPublishDelaySeconds,
  publishIntervalMs,
  remainingIntervalMs,
} from './lib/publish-pacing.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
/**
 * Reads a CLI flag's value.
 *
 * @param name - Flag name.
 * @param fallback - Default when absent.
 * @returns The value.
 */
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : Number(args[i + 1])
}
// Env fallbacks exist because changesets does NOT run the publish command through
// a shell: it treats the first token as the command and passes the rest as args to
// it, so `node script.mjs --limit 1` becomes npm's flags and fails EUNKNOWNCONFIG.
// Env vars survive that intact.
const DELAY_S = flag('delay', envPublishDelaySeconds(process.env.MOL_PUBLISH_DELAY))
const BURST_COUNT = envPublishBurstCount(process.env.MOL_PUBLISH_BURST_COUNT)
const BURST_DELAY_S = envPublishBurstDelaySeconds(process.env.MOL_PUBLISH_BURST_DELAY)
const LIMIT = flag('limit', Number(process.env.MOL_PUBLISH_LIMIT) || Infinity)
const DRY = args.includes('--dry-run')
const PHASE = process.env.MOL_PUBLISH_PHASE || 'all'
if (!['all', 'updates'].includes(PHASE)) throw new Error(`invalid MOL_PUBLISH_PHASE: ${PHASE}`)
// Packages the release holds because npm refused them (MOL_PUBLISH_HOLD, the
// Release workflow's `hold` input). They are still tried, so they ship the run
// after their trust link is fixed, but LAST, and their refusals never count as
// systemic: three of them first in the queue read as "auth is broken" and stopped
// the run before anything else was tried (2026-10-15: api-ai-tools never shipped).
const HOLD = new Set(
  (process.env.MOL_PUBLISH_HOLD ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean),
)
// Review holds are hard exclusions, not publish ordering. The committed record
// covers publish-only/resumed runs; this dispatch input covers --hold before a
// record exists. MOL_PUBLISH_HOLD above remains the independent npm-recovery
// mechanism whose packages are tried last.
const REVIEW_HOLD = new Set(
  (process.env.MOL_REVIEW_HOLD ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean),
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => performance.now()

// npm serves a new version 20–100 s after it acknowledges the upload, and the
// queue reaches a dependent about DELAY_S after its requirement. Failing that
// dependent sent it, and everything behind it, to a second dispatch: a whole
// workflow run and build of its own (Release 43572836181, 2026-11-14: 18 of 183
// packages). So the dependent goes to the end of the queue once, and when it
// comes round it waits for the requirement, at most this long from the ACK.
const SERVE_WAIT_MS = 10 * 60_000
const SERVE_POLL_MS = 15_000

/**
 * Every publishable `@molecule` package on disk.
 *
 * @returns Array of {name, dir}.
 */
function discover() {
  const found = []
  const walk = (dir) => {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (pkg.name?.startsWith('@molecule/') && !pkg.private) {
          // The exact @molecule versions it installs, and the required peers npm
          // 7+ installs for it: a package must not reach npm before either (see
          // the dependency check in the publish loop).
          found.push({
            name: pkg.name,
            dir,
            version: pkg.version,
            deps: exactMoleculeDeps(pkg),
            peers: requiredMoleculePeers(pkg),
          })
          // Deliberately NOT `return`: a package directory can contain more
          // packages. `packages/api/testing/` is @molecule/api-testing AND the
          // parent of @molecule/api-mock-server, so returning here excluded
          // mock-server from EVERY release — never published, never reported as
          // failed, simply never seen. A package the publisher cannot enumerate
          // is indistinguishable from one that is already up to date, which is
          // the worst shape a gap can take: invisible in both directions.
        }
      } catch (_error) {
        // Not a readable manifest — keep descending.
      }
    }
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const child = join(dir, entry)
      try {
        if (statSync(child).isDirectory()) walk(child)
      } catch (_error) {
        // Vanished mid-walk.
      }
    }
  }
  walk(join(ROOT, 'packages'))
  return found
}

/**
 * Names the registry reported as entirely absent (HTTP 404), filled in by the
 * scan below. A package here has never been published under any version.
 */
const neverPublished = new Set()

/**
 * Whether the registry has ever seen this package under any version.
 *
 * @param pkg - The package being published.
 * @returns False only when the scan positively observed a 404 for it.
 */
function existsOnRegistry(pkg) {
  return !neverPublished.has(pkg.name)
}

/**
 * Every version the registry serves, per package name, as this run read it.
 *
 * The scan already fetches each packument to answer "is this version there?", and
 * its version list is kept because a required peer is a RANGE: "is any published
 * version satisfying?" cannot be answered from one name@version. A name missing
 * from this map was never read; a name mapped to `null` could not be read and is
 * unknown — never "missing".
 */
const packuments = new Map()

/**
 * Read a package's packument, once per run.
 *
 * @param name - Package name.
 * @returns `{ versions }`, or null when the registry could not be read.
 */
async function packument(name) {
  if (packuments.has(name)) return packuments.get(name)
  // A TIMEOUT IS MANDATORY HERE. Without one, `fetch` can hang a socket
  // indefinitely — and it did: a run spent 45 minutes wedged in the registry
  // sweep, printing nothing, until it was killed. The registry throttles reads
  // too, so hung connections are the normal case under load, not an edge case.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (res.status === 404) {
        // The package does not exist AT ALL (not merely missing this version).
        // Recorded because a never-published package cannot have a trusted
        // publisher — npm's trust endpoint 404s on it — so its auth failure is
        // local to it and must not abort the fleet. See the ENEEDAUTH branch.
        neverPublished.add(name)
        const absent = { versions: [] }
        packuments.set(name, absent)
        return absent
      }
      if (!res.ok) {
        // A non-OK answer that is not 404 is UNKNOWN, not missing, and it is
        // TERMINAL for this run: cache it like an exhausted failure so a fleet
        // of dependents does not each pay a fresh request to learn the same
        // state. Callers decide what unknown means; nothing here assumes absent.
        packuments.set(name, null)
        return null
      }
      const body = await res.json()
      const entry = { versions: Object.keys(body.versions ?? {}) }
      packuments.set(name, entry)
      return entry
    } catch (_error) {
      // Timeout or network blip: one quick retry, then give up as UNKNOWN.
      // An empty version list here would be worse than useless — it would claim
      // a published package is missing and trigger a needless publish.
    }
  }
  // Cache the failure: reads are not rate-limited, but a fleet of dependents
  // re-paying two 15s timeouts each to learn the same "unknown" is a stalled run.
  packuments.set(name, null)
  return null
}

/**
 * Whether this exact name@version is already on the registry.
 *
 * @param name - Package name.
 * @param version - Version to check.
 * @returns True when already published, null when the registry could not be read.
 */
async function isPublished(name, version) {
  const entry = await packument(name)
  return entry === null ? null : entry.versions.includes(version)
}

/**
 * The published versions this run has read, per package name, in the shape the
 * ordering and gate rules in lib/publish-order.mjs take.
 *
 * @returns Map of name to versions, or to null for a package that could not be read.
 */
function knownVersions() {
  return new Map(
    [...packuments].map(([name, entry]) => [name, entry === null ? null : entry.versions]),
  )
}

/**
 * `name@version` this run uploaded and npm ACKNOWLEDGED, mapped to what its
 * last confirming read said: `'pending'` (the registry answered and does not
 * serve it yet) or `'unknown'` (the read itself did not complete).
 *
 * An ACK is a write receipt, not availability. `npm publish` returns before the
 * packument serves the version — mlcl Release 40614006613 got a 201 for 2.1.19
 * at 01:23:10Z and the registry still answered 404 for it ten minutes later
 * (2026-10-28). Treating the ACK as published put a version on npm that its
 * dependents were then allowed to require, so their installs failed ETARGET.
 */
const awaitingPublication = new Map()

/**
 * Re-read a package's packument because this run's own upload made the cached
 * copy stale.
 *
 * ONLY an acknowledged name is refreshed. Every other name keeps the one-read
 * cache `packument` maintains, including a read that failed — a fleet of
 * dependents must not each pay two 15 s timeouts to learn the same unanswered
 * state.
 *
 * @param name - Package name whose metadata this run's upload invalidated.
 * @returns `{ versions }`, or null when the registry could not be read.
 */
async function refreshPackument(name) {
  packuments.delete(name)
  // A 404 from BEFORE the upload ("never published") is exactly the stale
  // verdict being refreshed: leaving it would let existsOnRegistry keep
  // treating a brand-new package as absent after npm accepted it.
  neverPublished.delete(name)
  return packument(name)
}

/**
 * Confirm one acknowledged upload against the registry and record the result.
 *
 * The confirmation is bounded by `packument`'s own contract — one cached read,
 * two 15 s attempts at most — and happens once here and at most once more when
 * a dependent is gated, never as a per-upload wait. A version that is already
 * confirmed costs nothing; a name whose read already failed is terminal for
 * this run, so an outage is paid once instead of once per dependent.
 *
 * @param name - Package name.
 * @param version - The version this run uploaded.
 * @returns `'served'` when npm now lists the version, `'pending'` when it
 *   answered without it, `'unknown'` when it could not be read.
 */
async function confirmPublication(name, version) {
  const id = `${name}@${version}`
  if (publishedThisRun.has(id)) return 'served'
  if (packuments.get(name) === null) {
    awaitingPublication.set(id, 'unknown')
    return 'unknown'
  }
  const entry = await refreshPackument(name)
  const state = entry === null ? 'unknown' : entry.versions.includes(version) ? 'served' : 'pending'
  if (state === 'served') {
    publishedThisRun.add(id)
    awaitingPublication.delete(id)
  } else {
    awaitingPublication.set(id, state)
  }
  return state
}

/**
 * Why a required peer blocked a package, as one clause for the failure line.
 *
 * @param missing - The peer the gate returned missing.
 * @returns The clause.
 */
function peerBlockReason(missing) {
  if (missing.why === 'not-published-yet') {
    return `whose queued ${missing.version} has not been published yet`
  }
  if (missing.why === 'not-served-yet') {
    return 'which npm acknowledged but the registry is not serving yet'
  }
  if (missing.why === 'no-satisfying-version') return 'and no version on npm satisfies it'
  if (missing.why === 'registry-unknown') return 'and its registry state could not be read'
  return 'which is not a valid semver range'
}

/**
 * The `.publish-failures.json` entry for a package the gate refused.
 *
 * `reason` is the machine-readable half of the classification the release driver
 * reads BEFORE this entry's prose: `requirement-hold` means the gate knows the
 * requirement is not on npm (so the package is held with it),
 * `registry-unknown` means the registry could not say, and
 * `publication-pending` means the requirement WAS written and acknowledged but
 * the registry is not serving it yet. Only a known absence is a hold: a read
 * that failed and a version npm accepted but does not serve yet must both FAIL
 * the release, because holding them completes a wave that silently omits the
 * dependent and reports the wrong remediation (2026-08-27 lost a version behind
 * `failures: 0`; 2026-10-28 acknowledged 2.1.19 that the registry 404'd for
 * ten minutes).
 *
 * @param pkg - The package the gate refused.
 * @param missing - The requirement `missingDependency` named missing.
 * @param details - `error` of the failure that already named this requirement,
 *   the required-peer `cycle` this queued version belongs to (if any), and
 *   `unknown` — the scan's inconclusive name@version set, so an exact dependency
 *   whose read failed is not reported as a known absence.
 * @returns The failure entry: `{ name, error, reason }`.
 */
function blockedFailure(pkg, missing, { error, cycle, unknown }) {
  const readFailed =
    missing.why === 'registry-unknown' ||
    (missing.kind !== 'peer' && unknown.has(`${missing.name}@${missing.version}`))
  const notServed = missing.why === 'not-served-yet'
  const need =
    missing.kind === 'peer'
      ? `requires peer ${missing.name}@${missing.range}, ${peerBlockReason(missing)}`
      : readFailed
        ? `depends on ${missing.name}@${missing.version}, whose registry state could not be read`
        : notServed
          ? `depends on ${missing.name}@${missing.version}, which npm acknowledged but the registry is not serving yet`
          : `depends on ${missing.name}@${missing.version}, which is not on npm`
  const text =
    `blocked: ${need}${error ? ` (${error.slice(0, 160)})` : ''}` +
    (cycle
      ? ` | required-peer cycle: ${cycle} — publish one side with a range an already-published version satisfies, or drop one requirement`
      : '')
  return {
    name: pkg.name,
    error: text,
    reason: readFailed
      ? 'registry-unknown'
      : notServed
        ? 'publication-pending'
        : 'requirement-hold',
  }
}

const discovered = discover()
const heldRecord = existsSync(join(ROOT, HELD_CHANGESETS_FILE))
  ? parseHeldRecord(readFileSync(join(ROOT, HELD_CHANGESETS_FILE), 'utf8'))
  : null
const all = withoutHeldPackages(discovered, heldRecord, REVIEW_HOLD)
process.stderr.write(
  `discovered ${all.length} publishable packages` +
    (heldRecord || REVIEW_HOLD.size ? ` | review-held: ${discovered.length - all.length}\n` : '\n'),
)

all.sort((a, b) => a.name.localeCompare(b.name))

if (DRY) {
  const missing = []
  let unknown = 0
  let cursor = 0
  const worker = async () => {
    while (cursor < all.length) {
      const pkg = all[cursor++]
      const state = await isPublished(pkg.name, pkg.version)
      if (state === false) missing.push(pkg)
      else if (state === null) unknown++
    }
  }
  await Promise.all(Array.from({ length: 24 }, worker))
  const pending = missing.length
  const plan = publicationPlan(missing, { last: HOLD, registry: knownVersions() })
  missing.splice(0, missing.length, ...(PHASE === 'updates' ? plan.consumer : plan.ordered))
  process.stderr.write(
    `already published: ${all.length - pending - unknown} | to publish: ${missing.length}` +
      ` | deferred: ${pending - missing.length} | unknown: ${unknown}\n`,
  )
  missing.forEach((p) => console.log(`${p.name}@${p.version}`))
  process.exit(unknown ? 1 : 0)
}

// How many packages must fail auth, with NONE succeeding, before the run calls
// auth systemic and stops.
//
// It used to be one, and one is wrong: the queue is name-sorted, so a single
// untrusted package that happens to sort first aborts the whole release before
// any healthy package is attempted. api-code-sandbox-flyio did exactly that to
// a run with 8 packages queued, twice — it exists on the registry but was never
// trusted, because npm's trust endpoint 404s a package that does not exist yet
// and nobody re-ran the setup after its first publish.
//
// Trying a few costs nothing — rejections are not rate-limited publishes — and
// it distinguishes "this package is not trusted" from "the OIDC exchange is
// broken", which the first failure alone cannot.
const AUTH_FAILURES_BEFORE_SYSTEMIC = 3
let authFailures = 0

let done = 0
let failed = []
// Set to a short reason string when the run must abort mid-way. Both causes —
// the rate limiter and an auth failure — are ACCOUNT-WIDE, so continuing to the
// next package cannot succeed and only makes things worse.
let abortReason = null

/**
 * Stop every upload after npm's account-wide limiter, including diagnostics.
 *
 * @param pkg - The package npm refused.
 */
function abortForRateLimit(pkg) {
  process.stderr.write(
    `\n✗ RATE LIMITED on ${pkg.name}\n` +
      `  Published ${done} package(s) this run before hitting the limiter.\n` +
      `  Stopping immediately — per npm support, continued attempts keep the\n` +
      `  window shut. Wait a FULL 24h with zero publish attempts (including\n` +
      `  CI), then resume in small batches:  --limit 25 --delay 20\n`,
  )
  abortReason = 'rate limited'
}

// Scan the fleet with bounded concurrent reads before choosing a limited batch.
// Stopping at the first N missing names would fill a small batch with alphabetic
// newcomers before ever seeing an update at the end of the alphabet. The scan
// also supplies the complete queued requirement graph for both publish tiers.
// Only uploads are single-threaded and paced.
const todo = []
// Packages whose registry read was INCONCLUSIVE (state === null). They are
// rightly not published blind — but they must be REPORTED and must fail the
// run, because "I could not look" is not "nothing to do": on 2026-08-27 a
// transient read on @molecule/app-ide-react was silently skipped and the run
// reported "4/4 | failures: 0" while 1.6.0 never shipped (the downstream npm
// verify caught it). A re-dispatch resumes and picks the skipped package up.
const inconclusive = []
// The required-peer cycle each queued package belongs to, so the block that
// stops it can say re-dispatching will not help.
const cycleNotes = new Map()
{
  let cursor = 0
  let scanned = 0
  const worker = async () => {
    while (cursor < all.length) {
      const pkg = all[cursor++]
      const state = await isPublished(pkg.name, pkg.version)
      scanned++
      if (scanned % 100 === 0) {
        process.stderr.write(
          `  …scanned ${scanned}/${all.length}, found ${todo.length} to publish\n`,
        )
      }
      if (state === false) todo.push(pkg)
      // state === true  -> already there, skip
      // state === null  -> registry inconclusive; do not publish blind, but
      // record it so the summary tells the truth and the run exits non-zero.
      else if (state === null) inconclusive.push(`${pkg.name}@${pkg.version}`)
    }
  }
  await Promise.all(Array.from({ length: 24 }, worker))
  // Existing consumers first, including new requirements. The updates-only
  // dispatch confines propagation deferrals to this lane: pushing an update to
  // the end of a 500-package first-publish tail would defeat its priority.
  const plan = publicationPlan(todo, { last: HOLD, registry: knownVersions() })
  todo.splice(0, todo.length, ...(PHASE === 'updates' ? plan.consumer : plan.ordered))
  // Required peers can wait on each other, and then NO order of this queue makes
  // both installable. Name the cycle once per member, so a re-dispatch is not
  // mistaken for the answer; the gate below still refuses each member itself.
  const cycles = requiredPeerCycles(todo, { registry: knownVersions() })
  for (const cycle of cycles) {
    const members = cycle.join(' + ')
    for (const name of cycle) cycleNotes.set(name, members)
    process.stderr.write(
      `  ⚠ required-peer cycle among queued versions: ${members} — no order of this queue` +
        ` makes both installable as they stand\n`,
    )
  }
  process.stderr.write(
    `scanned ${scanned}/${all.length} | queued to publish: ${todo.length}` +
      (inconclusive.length ? ` | inconclusive (skipped): ${inconclusive.length}` : '') +
      `\n`,
  )
}

let attempted = 0
// name@version the registry has CONFIRMED it serves after this run's upload (or
// already served before it). An upload ACK is not enough to put an id here: the
// gate may let a dependent require only a version npm actually serves.
const publishedThisRun = new Set()
const queuedVersions = new Set(todo.map((p) => `${p.name}@${p.version}`))
// Packages moved once to the end of the queue to wait for a requirement.
const deferred = new Set()
// name@version → when npm acknowledged this run's upload of it, for the wait above.
const acknowledgedAt = new Map()
// name@version → the time a deferred dependent stops waiting for it.
const waitDeadlines = new Map()

/**
 * Whether a blocked package can wait at the end of the queue rather than fail:
 * its requirement is this run's acknowledged upload that npm does not serve yet,
 * or a queued version that is itself waiting at the end of the queue (and so
 * comes round before it).
 *
 * @param missing - What the requirement gate returned.
 * @returns True when the requirement can still become installable in this run.
 */
function deferrable(missing) {
  if (missing.why === 'not-served-yet') return true
  if (missing.why !== undefined && missing.why !== 'not-published-yet') return false
  return deferred.has(missing.name) && queuedVersions.has(`${missing.name}@${missing.version}`)
}

for (const pkg of todo) {
  if (abortReason) break
  // Bound ATTEMPTS, not successes. `done >= LIMIT` only counted publishes that
  // worked, so a `--limit 1` probe whose first package FAILED kept going — on
  // 2026-08-05 it attempted four and failed all four, which is precisely the
  // blast radius a probe exists to avoid.
  if (attempted >= LIMIT) break
  // Never publish a package whose install-time requirement is not on npm: it
  // would install nowhere. An exact dependency queued in this run must have gone
  // through first (the queue is ordered for both kinds); one the scan could not
  // read is not assumed present. Required peers are ranges, so their registry
  // state is read here when the scan did not reach them. The failure names the
  // requirement AND carries whether it was known absent, unreadable, or
  // acknowledged-but-not-yet-served, so the release holds this package only for
  // a requirement it KNOWS is missing.
  const unknown = new Set(inconclusive)
  /**
   * Evaluate the owning gate against this run's state.
   *
   * `packument` is async and cached, so the requirement reads are awaited here
   * rather than duplicated at the callsite.
   *
   * @returns The missing requirement, or null.
   */
  const evaluate = async () => {
    const requirementRegistry = new Map()
    for (const peer of [...(pkg.peers ?? []), ...(pkg.deps ?? [])]) {
      if (requirementRegistry.has(peer.name)) continue
      const entry = await packument(peer.name)
      requirementRegistry.set(peer.name, entry === null ? null : entry.versions)
    }
    return missingDependency(pkg, {
      queued: queuedVersions,
      published: publishedThisRun,
      unknown,
      registry: requirementRegistry,
      awaiting: awaitingPublication,
    })
  }
  let missingDep = await evaluate()
  // A requirement this run uploaded and npm acknowledged is re-confirmed here,
  // once per requirement name, before the package is refused: the registry may
  // simply have caught up since the ACK. Only an acknowledged name is refreshed
  // — every other packument keeps its one-read cache, including a failed read
  // (confirmPublication does not pay a terminal failure twice).
  const reconfirmed = new Set()
  while (missingDep?.why === 'not-served-yet') {
    const id = `${missingDep.name}@${missingDep.version}`
    if (reconfirmed.has(id) || !awaitingPublication.has(id)) break
    reconfirmed.add(id)
    await confirmPublication(missingDep.name, missingDep.version)
    missingDep = await evaluate()
  }
  if (missingDep && !deferred.has(pkg.name) && deferrable(missingDep)) {
    deferred.add(pkg.name)
    todo.push(pkg)
    process.stderr.write(
      `  … ${pkg.name}: ${missingDep.name}@${missingDep.version} is not served yet; moved to the end of the queue\n`,
    )
    continue
  }
  // Second time round: wait for the requirement, bounded from its ACK.
  while (missingDep?.why === 'not-served-yet' && deferred.has(pkg.name)) {
    const id = `${missingDep.name}@${missingDep.version}`
    if (!waitDeadlines.has(id))
      waitDeadlines.set(id, (acknowledgedAt.get(id) ?? now()) + SERVE_WAIT_MS)
    if (now() >= waitDeadlines.get(id)) break
    await sleep(SERVE_POLL_MS)
    await confirmPublication(missingDep.name, missingDep.version)
    missingDep = await evaluate()
  }
  if (missingDep) {
    const entry = blockedFailure(pkg, missingDep, {
      error: failed.find((f) => f.name === missingDep.name)?.error,
      cycle: cycleNotes.get(pkg.name),
      unknown,
    })
    failed.push(entry)
    process.stderr.write(`  ⚠ ${pkg.name}: ${entry.error}\n`)
    continue
  }
  attempted++
  const publishStartedAt = now()
  let published = false
  // How this package came to count as published — a real upload or npm saying
  // the version was already there. Printed per package below.
  let how = 'published'

  // A 429 ABORTS THE WHOLE RUN. This reverses the original design, on npm
  // support's explicit guidance (2026-08-04):
  //
  //   "Continued retries, even with backoff, can keep re-triggering the limiter."
  //   "npm publish rate limits cannot be manually raised, reset, or lifted; the
  //    limiter clears automatically after a cooldown window."
  //
  // So waiting-and-retrying does not ride out the throttle — it sustains it.
  // Backing off for 10 minutes and trying again is what kept the window shut all
  // night, publishing 80 packages in 8 hours. The correct response is to stop,
  // let the window cool for a full 24h, and resume in small batches (--limit).
  let realAttempts = 0

  // A tarball missing its own entry points installs and then fails every
  // import (ERR_MODULE_NOT_FOUND) — refuse it here, before npm has it.
  try {
    assertPackComplete(pkg.dir)
  } catch (error) {
    failed.push({ name: pkg.name, error: error.message })
    continue
  }

  while (!published && realAttempts < 3) {
    try {
      execFileSync(
        'npm',
        [
          'publish',
          '--access',
          'public',
          '--loglevel=notice',
          // npm's OWN retry loop burns ~70s per failure and, per npm support,
          // keeps re-triggering the limiter. We want one attempt and a clean
          // answer, not three hidden ones.
          '--fetch-retries=0',
        ],
        {
          cwd: pkg.dir,
          // stdin MUST be closed. With `stdio: 'pipe'` npm gets a live stdin, so
          // the moment it decides it wants a one-time password it prints the
          // prompt and blocks on a read that will never return. On 2026-08-05
          // that hung a single `npm publish` for 7.5 minutes with ZERO output
          // until the run was cancelled — and left to itself it would have
          // consumed the 6h job limit and published nothing. Closing stdin turns
          // an unbounded hang into an instant, readable error.
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          // Belt and braces: no single package may wedge a 577-package loop, for
          // any reason — prompt, stalled socket, or a hang we have not seen yet.
          timeout: 120_000,
          killSignal: 'SIGKILL',
          // Do NOT let a broken credential shadow the OIDC exchange.
          //
          // actions/setup-node with registry-url writes an .npmrc containing
          // `_authToken=${NODE_AUTH_TOKEN}`, and with no NPM_TOKEN secret that
          // expands to the literal placeholder. For a package that is already
          // trusted npm exchanges the OIDC token and never looks at it — which is
          // why 914 publish fine and this went unnoticed. For a package npm has
          // NOT seen, the exchange has nothing to match, npm falls back to that
          // garbage token, and the failure surfaces as a bare ENEEDAUTH that
          // reads like "untrusted" rather than "your npmrc is nonsense".
          //
          // Stripping both leaves OIDC as the only credential in the process, so
          // whatever npm reports is about trusted publishing and not about a
          // placeholder token.
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key !== 'NODE_AUTH_TOKEN' && key !== 'NPM_CONFIG_USERCONFIG',
            ),
          ),
        },
      )
      published = true
    } catch (error) {
      const out = `${error.stdout ?? ''}${error.stderr ?? ''}`
      // npm puts its NOTICES first (the tarball manifest, config warnings) and the
      // actual reason LAST, so the obvious `slice(0, 3)` captures pure noise and
      // discards the error — which is exactly what happened on 2026-08-05: four
      // failures reported nothing but 'npm warn Unknown user config "always-auth"'
      // and a 📦 line, and stdio:'pipe' means none of it reaches the CI log either.
      // Prefer real error lines; fall back to the TAIL, never the head.
      const errLines = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^npm (notice|warn)/i.test(l))
      const reason = (errLines.length ? errLines.slice(-4) : out.trim().split('\n').slice(-4))
        .join(' | ')
        .slice(0, 400)
      if (/E429|429 Too Many/i.test(out)) {
        abortForRateLimit(pkg)
        break
      }
      if (error.signal === 'SIGKILL') {
        // Killed by our own timeout. Report it as itself rather than letting it
        // land in the generic bucket, where a hang looks like a publish error.
        failed.push({
          name: pkg.name,
          error: `TIMED OUT after 120s — npm was likely blocked on a prompt. Tail: ${reason || '(no output at all)'}`,
        })
        break
      }
      if (/cannot publish over|EPUBLISHCONFLICT|previously published/i.test(out)) {
        published = true // Already there; done, not an error.
        how = 'already on registry (publish conflict)'
      } else if (
        /ENEEDAUTH|E401|401 Unauthorized|EOTP/i.test(out) &&
        (HOLD.has(pkg.name) ||
          !existsOnRegistry(pkg) ||
          done > 0 ||
          authFailures < AUTH_FAILURES_BEFORE_SYSTEMIC)
      ) {
        // A held package's refusal is the known one it is held for.
        if (!HOLD.has(pkg.name)) authFailures++
        // NOT systemic, for either of two reasons.
        //
        // (a) done > 0 — packages ALREADY published in this very run, so the
        //     OIDC exchange plainly works. Whatever is wrong is specific to
        //     this package (typically: it exists but was never trusted, e.g.
        //     one created outside the normal flow). Aborting here threw away
        //     a working run over one package, twice.
        //
        // (b) this package has simply never been published, so npm has
        // no trusted publisher for it — `npm trust` 404s on a package that does
        // not exist ({"message":"Package not found"}, verified 2026-08-06). Its
        // auth failure says nothing about the other 913.
        //
        // Treating it as systemic meant ONE new package halted the entire fleet
        // release, and since the run is name-ordered an `api-*` newcomer aborted
        // before any `app-*` package was reached. That is how a release carrying
        // an urgent fix to app-bonds-default-react published NOTHING, twice,
        // while reporting success.
        //
        // So: record it, keep going, and let the run's exit code carry it (see
        // the failure summary below). The genuinely systemic case is still caught
        // — if auth is broken for everyone, every package lands in `failed` and
        // the run exits non-zero with all of them named.
        // Print npm's OWN words, not just the label. "not trusted" is this
        // script's INFERENCE from a generic ENEEDAUTH/E401, and the inference is
        // the only thing the CI log carried — so every diagnosis of a skipped
        // package was made from a guess about an error nobody had read. npm
        // distinguishes an unconfigured trusted publisher from a scope
        // permission problem, a provenance E422, and an expired exchange; those
        // need different fixes and looked identical here.
        //
        // SELECT the error lines, do not tail the output. `npm publish` prints a
        // long `npm notice` block (files, size, integrity, the tarball name) AFTER
        // the failure, so the last N lines are the packing manifest and the actual
        // reason scrolls off. The first attempt at this printed
        // "npm notice filename: ...tgz" for all five failures — verbatim, useless,
        // and indistinguishable from a successful pack.
        const errorLines = out
          .split('\n')
          .filter((line) => /npm (error|ERR!|warn EOTP)/i.test(line) && !/^npm notice/i.test(line))
        const npmSaid = (errorLines.length ? errorLines : out.trim().split('\n').slice(-12))
          .join('\n      ')
          .trim()
        failed.push({
          name: pkg.name,
          error: `auth rejected (likely untrusted) — npm said: ${npmSaid.slice(0, 400)}`,
        })
        process.stderr.write(
          `  ⚠ ${pkg.name}: auth rejected — skipping, not aborting. npm said:\n      ${npmSaid}\n`,
        )
        // ENEEDAUTH hides WHY the OIDC exchange gave nothing. api-database-pglite
        // was refused twice on 2026-10-15 although its trust link (repo +
        // release.yml) was confirmed with `npm trust list`; the reason was in no
        // log. Re-run this one package with npm's own trace and print its OIDC
        // lines (npm logs the exchange's status and message, never a token).
        try {
          execFileSync(
            'npm',
            ['publish', '--access', 'public', '--fetch-retries=0', '--loglevel=silly'],
            {
              cwd: pkg.dir,
              stdio: ['ignore', 'pipe', 'pipe'],
              encoding: 'utf8',
              timeout: 120_000,
              killSignal: 'SIGKILL',
              env: Object.fromEntries(
                Object.entries(process.env).filter(
                  ([key]) => key !== 'NODE_AUTH_TOKEN' && key !== 'NPM_CONFIG_USERCONFIG',
                ),
              ),
            },
          )
          // The traced attempt went through: the first refusal was transient.
          failed.pop()
          published = true
          process.stderr.write(`      ${pkg.name}: published on the traced retry\n`)
        } catch (trace) {
          const traceOutput = `${trace.stdout ?? ''}${trace.stderr ?? ''}`
          if (/E429|429 Too Many/i.test(traceOutput)) {
            // Replace the obsolete auth diagnosis with the final refusal below.
            // The diagnostic is an upload too: it must stop the entire queue.
            failed.pop()
            abortForRateLimit(pkg)
          } else {
            const traced = traceOutput
              .split('\n')
              .filter((line) => /oidc|trusted|exchange|id[-_ ]token|provenance/i.test(line))
              .slice(0, 25)
            process.stderr.write(
              `      OIDC trace for ${pkg.name}:\n      ${traced.join('\n      ') || '(npm printed no OIDC lines — the exchange was never attempted)'}\n`,
            )
          }
        }
        // BREAK OUT OF THE RETRY LOOP. Retrying an auth rejection cannot help —
        // the credential does not change between attempts — and without this the
        // same package burned all three tolerated failures by itself and then
        // tripped the systemic check, which is the failure this branch exists to
        // prevent. One package, one auth failure.
        break
      } else if (/ENEEDAUTH|E401|401 Unauthorized|EOTP/i.test(out)) {
        // ALSO STOP THE ENTIRE RUN — an auth failure is systemic, never per-package.
        //
        // This message exists because npm makes the OIDC failure mode genuinely
        // unreadable. Read lib/utils/oidc.js: EVERY failure path is a bare
        // `return undefined` logged at `verbose`/`silly`, which is invisible at
        // the default loglevel. npm then falls back to the `_authToken` in
        // .npmrc — which, once NPM_TOKEN is deleted, setup-node has written as an
        // EMPTY string. So "this package has no trusted publisher configured"
        // surfaces as a plain ENEEDAUTH with nothing pointing at OIDC at all, and
        // would do so 577 times in a row.
        process.stderr.write(
          `\n✗ AUTH FAILED on ${pkg.name} — stopping (auth is systemic, not per-package).\n` +
            `  Published ${done} package(s) this run.\n\n` +
            `  On CI this almost always means the OIDC exchange silently declined and\n` +
            `  npm fell back to an empty token. Check, in order:\n` +
            `    1. Is this package trusted?  scripts/trust-publish-setup.mjs\n` +
            `       (npm cannot trust a package that is not on the registry yet —\n` +
            `        a brand-new package is fine — createPackage creates it via OIDC)\n` +
            `    2. Does the job grant  permissions: id-token: write ?\n` +
            `    3. Is npm >= 11.5.1?  Older npm has no OIDC support and fails the same way.\n` +
            `    4. Does the trusted publisher's workflow file match the one running?\n\n` +
            `  To see npm's own reason, re-run one package with --loglevel verbose and\n` +
            `  grep for "oidc" — those lines are hidden at the default loglevel.\n`,
        )
        abortReason = 'auth failed'
        break
      } else {
        realAttempts++
        if (realAttempts >= 3) {
          failed.push({ name: pkg.name, error: reason || '(no output)' })
          // Print it as it happens. A failure list at the very end is useless when
          // the run is long or gets cancelled — this is the only place the reason
          // reaches the CI log, since stdio is piped.
          process.stderr.write(`  \u2717 ${pkg.name}: ${reason}\n`)
          // npm's own reason for a bare 403 is only in its debug log (the terminal
          // text is the generic "In most cases\u2026"). Print the request/response and
          // OIDC lines so the CI log names the cause \u2014 app-margin-notes-react got a
          // bare 403 on every run from 2026-09-26 with nothing else to go on.
          // npm redacts tokens in this log.
          const logPath = /complete log of this run can be found in:\s*(\S+)/.exec(out)?.[1]
          if (logPath) {
            try {
              const lines = readFileSync(logPath, 'utf8')
                .split('\n')
                .filter((l) => /http|oidc|403|forbidden|publish|provenance|access|error/i.test(l))
                .slice(-40)
              process.stderr.write(
                `    npm debug log (${logPath}):\n${lines.map((l) => `      ${l}`).join('\n')}\n`,
              )
            } catch (logError) {
              process.stderr.write(
                `    (could not read npm debug log ${logPath}: ${logError.message})\n`,
              )
            }
          }
        }
      }
    }
  }

  if (published) {
    done++
    // npm ACCEPTED the upload. That is a receipt for the write, not proof the
    // registry serves the version — and only a served version may be required
    // by a dependent. Confirm BEFORE any later package is gated, and expose the
    // version only when this read lists it. A slow registry is not a failure of
    // this package: the release's own bounded propagation wait owns that verdict
    // (scripts/release.mjs → awaitPropagation), so the run records the pending
    // publication and keeps going. A dependent that needs it waits at the end of
    // the queue, and is blocked with `publication-pending` only when the registry
    // still does not serve it SERVE_WAIT_MS after this ACK. A later dispatch skips this version once
    // its scan sees it served. While metadata still lags, another dispatch may
    // attempt the upload and receive a conflict; this is not durable ACK recovery.
    const availability = await confirmPublication(pkg.name, pkg.version)
    if (availability !== 'served') acknowledgedAt.set(`${pkg.name}@${pkg.version}`, now())
    // One line PER package, as it happens. The summary alone ("6/6 published")
    // cannot say WHICH packages landed or how — on 2026-09-02 a run reported 6/6
    // while npm never served @molecule/app-ide-react@1.10.0, and nothing in the
    // CI log could distinguish a real upload from a conflict-counted-as-success
    // or say whether that package was even reached.
    process.stderr.write(
      `  \u2713 ${pkg.name}@${pkg.version} ${how}` +
        (availability === 'served'
          ? ''
          : ` \u2014 npm acknowledged it; the registry is not serving it yet (${availability})`) +
        ` (${done}/${todo.length - deferred.size})\n`,
    )
    if (attempted < LIMIT && pkg !== todo.at(-1)) {
      const intervalMs = publishIntervalMs({
        attempted,
        delaySeconds: DELAY_S,
        burstCount: BURST_COUNT,
        burstDelaySeconds: BURST_DELAY_S,
      })
      const waitMs = remainingIntervalMs(publishStartedAt, intervalMs, now())
      if (waitMs > 0) await sleep(waitMs)
    }
  } else if (!failed.some((f) => f.name === pkg.name)) {
    failed.push({ name: pkg.name, error: `stopped: ${abortReason}` })
  }
}

process.stderr.write(
  `\nDONE. published this run: ${done}/${todo.length - deferred.size} queued | fleet: ${all.length} | failures: ${failed.length}` +
    (inconclusive.length ? ` | inconclusive (NOT published): ${inconclusive.length}` : '') +
    (awaitingPublication.size
      ? ` | acknowledged, not yet served: ${awaitingPublication.size}`
      : '') +
    `\n`,
)
if (awaitingPublication.size) {
  // Not a failure of THIS run: the release waits, bounded, for npm to serve
  // every target and fails there if it never does. Naming them is what keeps a
  // "published" that npm never served from looking like success — the 2026-09-02
  // shape, where `6/6` hid a version npm never listed.
  process.stderr.write(
    `acknowledged but not yet served by the registry:\n` +
      [...awaitingPublication]
        .slice(0, 10)
        .map(([id, state]) => `  ${id} (${state})\n`)
        .join('') +
      `  dependents are blocked (publication-pending) until the registry serves them; a re-dispatch resumes\n`,
  )
}
if (failed.length) {
  writeFileSync(join(ROOT, '.publish-failures.json'), JSON.stringify(failed, null, 2))
  failed.slice(0, 10).forEach((f) => process.stderr.write(`  ${f.name}: ${f.error}\n`))
  process.stderr.write(`full list: molecule/.publish-failures.json\n`)
  // A failed publish is a failed run. Exiting 0 here let a Release refuse every
  // package it was asked to publish and still report success (2026-09-29).
  process.exitCode = 1
}
if (inconclusive.length) {
  // An inconclusive read means a package MAY still need publishing — the run is
  // not a success. Name them and exit non-zero; a re-dispatch resumes cleanly
  // (already-published packages are skipped by the scan).
  inconclusive.slice(0, 10).forEach((n) => process.stderr.write(`  inconclusive: ${n}\n`))
  process.stderr.write(`re-dispatch the Release to retry the inconclusive package(s)\n`)
  process.exit(1)
}
