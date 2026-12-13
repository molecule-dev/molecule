import { computeLeaderboard, isInWindow, resolveWindow } from '@molecule/api-leaderboard'

const now = new Date('2026-04-15T14:30:00.000Z')
const events = [
  { user_id: 'alice', value: 100, when: new Date('2026-04-15T09:00:00.000Z') },
  { user_id: 'alice', value: 50, when: new Date('2026-04-15T12:00:00.000Z') },
  { user_id: 'bob', value: 150, when: new Date('2026-04-15T08:00:00.000Z') },
  { user_id: 'carol', value: 80, when: new Date('2026-04-14T10:00:00.000Z') },
  { user_id: 'dave', value: 200, when: new Date('2026-04-15T10:00:00.000Z'), scopeKey: 'cohort-1' },
  { user_id: 'erin', value: 150, when: new Date('2026-04-15T11:00:00.000Z') },
]

const windows = ['daily', 'weekly', 'monthly', 'all-time'].map((w) => {
  const r = resolveWindow(w, now)
  return {
    window: w,
    start: r.start?.toISOString() ?? null,
    end: r.end?.toISOString() ?? null,
    inWindow: isInWindow(events[0].when, r),
  }
})

const custom = {
  start: new Date('2026-04-14T00:00:00.000Z'),
  end: new Date('2026-04-15T11:30:00.000Z'),
}

console.log(
  JSON.stringify({
    windows,
    sumDailyEarliest: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'earliest' },
      aggregation: 'sum',
    }),
    sumDailyUserId: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
      aggregation: 'sum',
    }),
    maxAllTime: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'all-time', now, tieBreak: 'user_id' },
      aggregation: 'max',
    }),
    countAllTime: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'all-time', now, tieBreak: 'user_id' },
      aggregation: 'count',
    }),
    latestDaily: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, tieBreak: 'user_id' },
      aggregation: 'latest',
    }),
    scoped: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'daily', now, scopeKey: 'cohort-1' },
      aggregation: 'sum',
    }),
    paged: computeLeaderboard({
      events,
      options: { metric: 'xp', window: 'all-time', now, tieBreak: 'user_id', offset: 1, limit: 2 },
      aggregation: 'sum',
    }),
    custom: computeLeaderboard({
      events,
      options: { metric: 'xp', window: custom, tieBreak: 'user_id' },
      aggregation: 'sum',
    }),
  }),
)
