import { rankScore, toEpochMs, sign, hoursBetween } from '@molecule/api-rank-score'
const rows = []
for (const algorithm of [
  'hn',
  'reddit-hot',
  'reddit-best',
  'reddit-controversial',
  'recency',
  'score',
]) {
  for (const [ups, downs] of [
    [0, 0],
    [1, 0],
    [0, 9],
    [2, 8],
    [100, 100],
    [5000, 3],
  ]) {
    for (const createdAt of [-3600000, 0, 500, 900000, 40000000]) {
      for (const gravity of [undefined, 0, 1.3, 2]) {
        const now = 900000
        rows.push({
          algorithm,
          ups,
          downs,
          createdAt,
          now,
          gravity,
          score: rankScore(algorithm, { ups, downs, createdAt }, { now, gravity }),
        })
      }
    }
  }
}
const iso = '2024-01-02T03:04:05.123+01:00'
const errors = []
for (const run of [
  () => toEpochMs('bad'),
  () => toEpochMs(Infinity),
  () => rankScore('bad', {}, {}),
]) {
  try {
    run()
  } catch (error) {
    errors.push(error.message)
  }
}
console.log(
  JSON.stringify({
    rows,
    errors,
    iso,
    epoch: toEpochMs(iso),
    date: toEpochMs(new Date(iso)),
    hours: hoursBetween(200, 150),
    signs: [-1, 0, 1, NaN].map(sign),
  }),
)
