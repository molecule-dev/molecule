import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , module] = process.argv
const {
  createSeededRandom,
  FIXTURE_NOW,
  futureDate,
  pick,
  randomDollars,
  randomInt,
  recentDate,
  seededUUID,
  seedFromPath,
} = await import(pathToFileURL(join(module, '../fixtures/index.js')).href)

const fixtures = [
  ['rust-finance', '/accounts', 0],
  ['rust-finance', '/transactions', 42],
  ['rust-store', '/résumé', 0xffffffff],
  ['rust-🎨', '/products/💡'],
  ['rust-é', '/über'],
  ['rust-é', '/über'],
  ['rust', '/日本語', 0x80000000],
  ['', ''],
]

const reports = fixtures.map(([app, path, override]) => {
  const hash = seedFromPath(app, path)
  const seed = override ?? hash
  const random = createSeededRandom(seed)
  return {
    app,
    path,
    hash,
    seed,
    observations: {
      samples: Array.from({ length: 32 }, () => random() * 4294967296),
      missing: pick(random, []) ?? null,
      choice: pick(random, ['rust-one', 'rust-two', 'rust-three']),
      integer: randomInt(random, -82, 914),
      fixed: randomInt(random, 9, 9),
      cents: Math.round(randomDollars(random, -12.8, 71.4) * 100),
      before: recentDate(random),
      after: futureDate(random),
      ids: [seededUUID(random), seededUUID(random)],
      fixedNow: FIXTURE_NOW.toISOString(),
    },
  }
})
process.stdout.write(JSON.stringify(reports))
