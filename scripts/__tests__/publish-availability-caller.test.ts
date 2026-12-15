/**
 * The publisher exposes a version to its dependents only once the REGISTRY
 * serves it — not when npm merely acknowledges the upload.
 *
 * `npm publish` answers the PUT before the packument lists the version: mlcl
 * Release 40614006613 was acknowledged 2.1.19 at 01:23:10Z while the registry
 * still answered 404 for it ten minutes later (2026-10-28). The publisher's old
 * post-ACK branch added the id to `publishedThisRun` unconditionally, and the
 * gate then let dependents require it, so an install of those dependents failed
 * ETARGET.
 *
 * This test drives the ACTUAL producer callsite — the `if (published)` branch
 * read out of `publish-paced.mjs` with the TypeScript parser and evaluated in an
 * isolated VM — together with the actual requirement gate. Importing the
 * publisher would execute it, and a test must never be able to publish; no npm
 * process, filesystem write or network call exists in this harness.
 */
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  exactMoleculeDeps,
  missingDependency,
  requiredMoleculePeers,
} from '../lib/publish-order.mjs'
import { publishIntervalMs, remainingIntervalMs } from '../lib/publish-pacing.mjs'

const source = readFileSync(new URL('../publish-paced.mjs', import.meta.url), 'utf8')
const file = ts.createSourceFile('publish-paced.mjs', source, ts.ScriptTarget.Latest, true)

/**
 * One top-level function declaration from the publisher source.
 *
 * @param name - Declared name.
 * @returns Its source text, or null when this source does not declare it.
 */
function declaration(name: string): string | null {
  const found = file.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return found ? found.getText(file) : null
}

/**
 * A function the source must declare for the harness to be meaningful.
 *
 * @param name - Declared name.
 * @returns Its source text.
 */
function required(name: string): string {
  const found = declaration(name)
  if (!found) throw new Error(`publish-paced.mjs no longer declares ${name}`)
  return found
}

const functions = [
  required('packument'),
  required('peerBlockReason'),
  required('blockedFailure'),
  required('deferrable'),
  // Absent only from the pre-fix publisher, which never confirmed an ACK.
  declaration('refreshPackument') ?? '',
  declaration('confirmPublication') ?? '',
]
  .filter(Boolean)
  .join('\n')

/**
 * A top-level `const` from the publisher source, verbatim.
 *
 * @param name - Declared name.
 * @returns Its statement text.
 */
function constant(name: string): string {
  const found = file.statements.find(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declared) => ts.isIdentifier(declared.name) && declared.name.text === name,
      ),
  )
  if (!found) throw new Error(`publish-paced.mjs no longer declares ${name}`)
  return found.getText(file)
}

// The real wait bounds, so a test counts reads against what the publisher waits.
const constants = [constant('SERVE_WAIT_MS'), constant('SERVE_POLL_MS')].join('\n')
const { SERVE_WAIT_MS, SERVE_POLL_MS } = runInContext(
  `${constants};\n({ SERVE_WAIT_MS, SERVE_POLL_MS })`,
  createContext({}),
) as { SERVE_WAIT_MS: number; SERVE_POLL_MS: number }

const loop = file.statements.find(
  (statement) => ts.isForOfStatement(statement) && statement.expression.getText(file) === 'todo',
)
if (!loop || !ts.isForOfStatement(loop) || !ts.isBlock(loop.statement)) {
  throw new Error('Missing actual publisher loop')
}
const ackStatement = loop.statement.statements.find(
  (statement) => ts.isIfStatement(statement) && statement.expression.getText(file) === 'published',
)
if (!ackStatement || !ts.isIfStatement(ackStatement)) {
  throw new Error('Missing actual publish-ACK branch')
}
// The real post-ACK statements, verbatim. This is the producer of
// `publishedThisRun`, so a helper-only correction cannot satisfy this file.
const ack = ackStatement.getText(file)
const boundary = loop.statement.statements.findIndex(
  (statement) => statement.getText(file) === 'attempted++',
)
if (boundary < 0) throw new Error('Missing upload-attempt boundary')
// The actual gate and its `continue`. Stops before any upload side effect.
const gate = loop.statement.statements
  .slice(0, boundary)
  .map((statement) => statement.getText(file))
  .join('\n')

/** A registry answer the fake serves. */
interface Answer {
  status: number
  versions?: string[]
}

/** A served packument. */
const served = (...versions: string[]): Answer => ({ status: 200, versions })

/** An HTTP answer that is not OK. */
const refused = (status: number): Answer => ({ status })

/**
 * The run state an id-confirming set must carry.
 *
 * The pre-fix producer calls `add`; the corrected producer records the
 * confirmation through `set`. Supporting both is what makes the old source RUN
 * here, so its defect surfaces as a failed assertion instead of a type error.
 */
class ConfirmedSet extends Map<string, string> {
  /**
   * Records a confirmed id in the legacy producer's shape.
   *
   * @param id - `name@version`.
   * @returns This map.
   */
  add(id: string): this {
    this.set(id, 'served')
    return this
  }
}

/** One package as `discover()` presents it. */
interface Publishable {
  name: string
  version: string
  deps: Array<{ name: string; version: string }>
  peers: Array<{ name: string; range: string }>
}

/** A `.publish-failures.json` entry. */
interface FailureEntry {
  name: string
  error: string
  reason?: string
}

/**
 * A manifest as the publisher's `discover()` presents it to the gate.
 *
 * @param manifest - package.json fields.
 * @returns The queue entry.
 */
function publishable(manifest: Record<string, unknown>): Publishable {
  return {
    name: manifest.name as string,
    version: manifest.version as string,
    deps: exactMoleculeDeps(manifest),
    peers: requiredMoleculePeers(manifest),
  }
}

/**
 * Builds the VM context and the fake registry for one scenario.
 *
 * @param answers - Per package name, the answer(s) the fake registry serves. A
 *   list is consumed in order, its last answer repeating — that is how "the
 *   registry caught up" is expressed.
 * @returns The state plus the two callsites the publisher actually runs.
 */
function harness(answers: Record<string, Answer | Answer[]>) {
  const urls: string[] = []
  const queues = new Map<string, Answer[]>(
    Object.entries(answers).map(([name, answer]) => [
      name,
      Array.isArray(answer) ? [...answer] : [answer],
    ]),
  )
  const packuments = new Map<string, { versions: string[] } | null>()
  const neverPublished = new Set<string>()
  const publishedThisRun = new ConfirmedSet()
  const awaitingPublication = new Map<string, string>()
  const queuedVersions = new Set<string>()
  const failed: FailureEntry[] = []
  const writes: string[] = []
  // A fake clock: the publisher's sleep advances it, so a bounded wait ends at
  // once instead of in real minutes.
  let clock = 0
  const context = createContext({
    AbortSignal: { timeout: () => ({}) },
    Map,
    Set,
    fetch: async (url: string) => {
      const name = decodeURIComponent(url.replace('https://registry.npmjs.org/', ''))
      urls.push(name)
      const queue = queues.get(name)
      if (!queue?.length) throw new Error(`unexpected registry read: ${name}`)
      const answer = queue.length > 1 ? queue.shift()! : queue[0]
      return {
        status: answer.status,
        ok: answer.status === 200,
        json: async () => ({
          versions: Object.fromEntries((answer.versions ?? []).map((v) => [v, {}])),
        }),
      }
    },
    packuments,
    neverPublished,
    publishedThisRun,
    awaitingPublication,
    failed,
    missingDependency,
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
    deferred: new Set<string>(),
    acknowledgedAt: new Map<string, number>(),
    waitDeadlines: new Map<string, number>(),
    afterAdmit: async () => {},
    DELAY_S: 0,
    BURST_COUNT: 0,
    BURST_DELAY_S: 0,
    publishStartedAt: 0,
    publishIntervalMs,
    remainingIntervalMs,
    inconclusive: [] as string[],
    queuedVersions,
    cycleNotes: new Map<string, string>(),
    attempted: 0,
    LIMIT: 1,
    abortReason: null,
    how: 'published',
    // The branch under test is the publisher's success path.
    published: true,
    pkg: null as Publishable | null,
    todo: [] as Publishable[],
    process: { stderr: { write: (text: string) => writes.push(text) } },
  })

  /**
   * Runs the real ACK branch for one uploaded package.
   *
   * @param pkg - The package npm acknowledged.
   * @returns What the run recorded, in the shape the assertions read.
   */
  const land = async (pkg: Publishable) => {
    // The scan queues every package it will try before the loop starts; the
    // gate compares a requirement against that same queue.
    queuedVersions.add(`${pkg.name}@${pkg.version}`)
    context.pkg = pkg
    const result = (await runInContext(
      `${functions}\n(async () => { let done = 0\n${ack}\n` +
        'return { done, published: [...publishedThisRun.keys()], awaiting: [...awaitingPublication] } })()',
      context,
    )) as { done: number; published: string[]; awaiting: Array<[string, string]> }
    return result
  }

  /**
   * Runs the real requirement gate over a queue, in the publisher's own loop shape.
   *
   * @param pkgs - The queue, in publish order; all of it counts as queued.
   * @param afterAdmit - What happens to an admitted package (an upload ACK, say).
   * @returns The admitted package names, in the order the gate let them through.
   */
  const run = async (
    pkgs: Publishable[],
    afterAdmit: (pkg: Publishable) => Promise<unknown> = async () => {},
  ) => {
    for (const pkg of pkgs) queuedVersions.add(`${pkg.name}@${pkg.version}`)
    context.todo = [...pkgs]
    context.afterAdmit = afterAdmit
    return (await runInContext(
      `${functions}\n(async () => { ${constants}\nconst admitted = []\nfor (const pkg of todo) {\n${gate}\n` +
        'admitted.push(pkg.name)\nawait afterAdmit(pkg)\n} return admitted })()',
      context,
    )) as string[]
  }

  /**
   * Runs the real requirement gate for one dependent.
   *
   * @param pkg - The package about to be published.
   * @returns How many packages the gate admitted.
   */
  const admit = async (pkg: Publishable) => (await run([pkg])).length

  return {
    land,
    admit,
    run,
    urls,
    failed,
    writes,
    publishedThisRun,
    awaitingPublication,
  }
}

const STOCK = '@molecule/api-stock'
const RUNTIME = '@molecule/app-storefront-runtime'

const stock = publishable({ name: STOCK, version: '2.0.0' })

const consumerOfStock = publishable({
  name: '@molecule/app-storefront',
  version: '3.0.0',
  dependencies: { [STOCK]: '2.0.0' },
})

const peerConsumer = publishable({
  name: '@molecule/app-storefront',
  version: '3.0.0',
  peerDependencies: { [RUNTIME]: '^3.0.0' },
})

describe('the ACK branch exposes only a registry-confirmed version', () => {
  it('records an upload the registry already serves and admits its dependent', async () => {
    const h = harness({ [STOCK]: served('1.0.0', '2.0.0') })
    const landed = await h.land(stock)
    expect(landed.published).toContain(`${STOCK}@2.0.0`)
    expect(landed.awaiting).toEqual([])
    expect(await h.admit(consumerOfStock)).toBe(1)
    expect(h.failed).toEqual([])
  })

  it('blocks the exact dependent of a delayed ACK once the bounded wait ends unserved', async () => {
    const id = `${STOCK}@2.0.0`
    const h = harness({ [STOCK]: served('1.0.0') })
    const landed = await h.land(stock)
    expect(landed.published).not.toContain(id)
    expect(landed.awaiting).toEqual([[id, 'pending']])
    expect(await h.admit(consumerOfStock)).toBe(0)
    expect(h.writes.join('')).toContain(`${id} is not served yet; moved to the end of the queue`)
    expect(h.failed).toHaveLength(1)
    expect(h.failed[0]).toMatchObject({
      name: '@molecule/app-storefront',
      reason: 'publication-pending',
    })
    expect(h.failed[0].error).toContain('npm acknowledged but the registry is not serving yet')
    // One read for the ACK, one re-read each time the dependent is gated (first
    // pass, end of the queue), then one per poll until SERVE_WAIT_MS after the
    // ACK — bounded, never open-ended.
    expect(h.urls.filter((name) => name === STOCK)).toHaveLength(3 + SERVE_WAIT_MS / SERVE_POLL_MS)
  })

  it('publishes the rest of the queue first, then the dependent once npm serves its requirement', async () => {
    const h = harness({
      [STOCK]: [served('1.0.0'), served('1.0.0'), served('1.0.0'), served('1.0.0', '2.0.0')],
    })
    await h.land(stock)
    const independent = publishable({ name: '@molecule/api-unrelated', version: '1.0.0' })
    expect(await h.run([consumerOfStock, independent])).toEqual([
      '@molecule/api-unrelated',
      '@molecule/app-storefront',
    ])
    expect(h.failed).toEqual([])
    expect(h.publishedThisRun.has(`${STOCK}@2.0.0`)).toBe(true)
  })

  it('carries a dependent of a waiting package through the same run', async () => {
    const base = publishable({ name: STOCK, version: '2.0.0' })
    const middle = publishable({
      name: '@molecule/api-stock-sync',
      version: '1.0.0',
      dependencies: { [STOCK]: '2.0.0' },
    })
    const top = publishable({
      name: '@molecule/app-storefront',
      version: '3.0.0',
      dependencies: { '@molecule/api-stock-sync': '1.0.0' },
    })
    const independent = publishable({ name: '@molecule/api-unrelated', version: '1.0.0' })
    const h = harness({
      // ACK read, the middle package's first gate, then served on its wait.
      [STOCK]: [served('1.0.0'), served('1.0.0'), served('1.0.0', '2.0.0')],
      // Not served when the top package is first gated; served once uploaded.
      '@molecule/api-stock-sync': [served(), served('1.0.0')],
      '@molecule/api-unrelated': served('1.0.0'),
    })
    await h.land(base)
    expect(await h.run([middle, top, independent], h.land)).toEqual([
      '@molecule/api-unrelated',
      '@molecule/api-stock-sync',
      '@molecule/app-storefront',
    ])
    expect(h.failed).toEqual([])
  })

  it('keeps a delayed ACK out of publishedThisRun and blocks a required peer', async () => {
    const runtime = publishable({ name: RUNTIME, version: '3.0.0' })
    const id = `${RUNTIME}@3.0.0`
    const h = harness({ [RUNTIME]: served('2.9.0') })
    const landed = await h.land(runtime)
    expect(landed.published).not.toContain(id)
    expect(landed.awaiting).toEqual([[id, 'pending']])
    expect(await h.admit(peerConsumer)).toBe(0)
    expect(h.failed[0]).toMatchObject({ reason: 'publication-pending' })
    expect(h.failed[0].error).toContain('requires peer @molecule/app-storefront-runtime@^3.0.0')
  })

  it('fails closed as registry-unknown when the confirming read could not be made', async () => {
    const h = harness({ [STOCK]: refused(503) })
    const landed = await h.land(stock)
    expect(landed.published).toEqual([])
    expect(landed.awaiting).toEqual([[`${STOCK}@2.0.0`, 'unknown']])
    expect(await h.admit(consumerOfStock)).toBe(0)
    expect(h.failed[0]).toMatchObject({ reason: 'registry-unknown' })
    expect(h.failed[0].error).toContain('whose registry state could not be read')
    // The failed read is cached: a dependent does not pay it a second time.
    expect(h.urls.filter((name) => name === STOCK)).toHaveLength(1)
  })

  it('admits the dependent when a later refresh sees the version served', async () => {
    const id = `${STOCK}@2.0.0`
    const h = harness({ [STOCK]: [served('1.0.0'), served('1.0.0', '2.0.0')] })
    const landed = await h.land(stock)
    expect(landed.awaiting).toEqual([[id, 'pending']])
    expect(await h.admit(consumerOfStock)).toBe(1)
    expect(h.failed).toEqual([])
    expect(h.publishedThisRun.has(id)).toBe(true)
    expect(h.awaitingPublication.has(id)).toBe(false)
  })
})

describe('the availability boundary does not over-block', () => {
  it('lets a served compatible alternative carry the dependent past an unserved queued major', async () => {
    const runtime = publishable({ name: RUNTIME, version: '3.0.0' })
    const olderRange = publishable({
      name: '@molecule/app-storefront',
      version: '3.0.0',
      peerDependencies: { [RUNTIME]: '^2.0.0' },
    })
    const h = harness({ [RUNTIME]: served('2.5.0') })
    const landed = await h.land(runtime)
    expect(landed.published).not.toContain(`${RUNTIME}@3.0.0`)
    expect(await h.admit(olderRange)).toBe(1)
    expect(h.failed).toEqual([])
    // The served alternative answered from the cached read; the unserved major
    // was never waited on.
    expect(h.urls.filter((name) => name === RUNTIME)).toHaveLength(1)
  })

  it('never gates an optional peer', async () => {
    const optional = publishable({
      name: '@molecule/app-optional',
      version: '1.0.0',
      peerDependencies: { [RUNTIME]: '^3.0.0' },
      peerDependenciesMeta: { [RUNTIME]: { optional: true } },
    })
    const h = harness({})
    expect(optional.peers).toEqual([])
    expect(await h.admit(optional)).toBe(1)
    expect(h.failed).toEqual([])
    expect(h.urls).toEqual([])
  })

  it('publishes an independent package while another ACK is unserved', async () => {
    const h = harness({ [STOCK]: served('1.0.0') })
    await h.land(stock)
    const independent = publishable({ name: '@molecule/api-unrelated', version: '1.0.0' })
    expect(await h.admit(independent)).toBe(1)
    expect(h.failed).toEqual([])
  })
})
