/**
 * Vue leaderboard row.
 *
 * Exports `<LeaderboardRow>` — rank + avatar + name + score with optional
 * rank-delta indicator, subtitle, and current-user highlight. Pass default
 * slot or `children` to compose custom row content without legacy slot props,
 * or combine with `LeaderboardRowRank`, `LeaderboardRowBody`,
 * `LeaderboardRowName`, `LeaderboardRowSubtitle`, and `LeaderboardRowScore`
 * (each accepts `children`, `className`, and `dataMolId`). Props: `children?`,
 * `rank?`, `name?`, `score?`, `avatarSrc?`, `rankDelta?`, `subtitle?`, `isMe?`,
 * `onClick?`, `className?`. It is the Vue counterpart of
 * `@molecule/app-leaderboard-row-react`: same props and the same DOM for the
 * same input.
 *
 * @example
 * ```ts
 * import { createApp, defineComponent, h } from 'vue'
 * import { LeaderboardRow } from '@molecule/app-leaderboard-row-vue'
 *
 * const App = defineComponent({
 *   setup() {
 *     return () =>
 *       h(LeaderboardRow, {
 *         rank: 1,
 *         name: 'Alice Chen',
 *         avatarSrc: '/avatars/alice.png',
 *         score: 4820,
 *         rankDelta: 2,
 *         subtitle: 'Team Phoenix',
 *         isMe: false,
 *         onClick: () => openProfile('alice'),
 *       })
 *   },
 * })
 *
 * createApp(App).mount('#app')
 * ```
 *
 * @remarks
 * - Ranks 1–3 render medal emoji (gold/silver/bronze) INSTEAD of the rank
 *   number; rank 4+ renders `#n`. There is no prop to disable the medals.
 * - `rankDelta` arrows use hardcoded green/red hex colors and `isMe` uses a
 *   fixed light-blue translucent background — neither follows the app theme,
 *   and the `isMe` tint is tuned for light backgrounds. Override via
 *   `className` where that clashes with a dark theme.
 * - When `name` is not a plain string the avatar's accessible name falls back
 *   to the hardcoded English string 'Player' — pass a string `name` in
 *   localized apps.
 * - `onClick` gives the row a pointer cursor but no keyboard/role semantics.
 * - Requires a wired ClassMap bond; `<Avatar>` comes from
 *   `@molecule/app-ui-vue`. Node-valued props (`name`, `score`, `subtitle`)
 *   arrive as a prop AND a same-named slot; the component accepts either.
 *
 * @module
 */

export * from './LeaderboardRow.js'
export * from './types.js'
