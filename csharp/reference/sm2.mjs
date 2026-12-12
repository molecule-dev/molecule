import {
  DEFAULT_EASE_FACTOR,
  MIN_EASE_FACTOR,
  initialSm2State,
  reviewSm2,
} from '@molecule/api-spaced-repetition'
const now = new Date('2024-02-29T23:59:59.999Z')
const rows = []
function record(state) {
  rows.push([
    state.ease_factor,
    state.interval_days,
    state.repetitions,
    state.lapses,
    state.next_review.getTime(),
  ])
}
const start = initialSm2State(now)
record(start)
function walk(state, depth) {
  if (!depth) return
  for (let i = 0; i <= 5; i++) {
    const next = reviewSm2(state, i, { now })
    record(next)
    walk(next, depth - 1)
  }
}
walk(start, 5)
record(reviewSm2({ ...start, interval_days: 5, repetitions: 2 }, 4, { now }))
console.log(JSON.stringify({ defaults: [DEFAULT_EASE_FACTOR, MIN_EASE_FACTOR], rows }))
