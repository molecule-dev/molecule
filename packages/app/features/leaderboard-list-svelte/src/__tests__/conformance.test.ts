// @vitest-environment jsdom
/**
 * Svelte conformance of `@molecule/app-leaderboard-list-svelte`: every `@molecule/app-leaderboard-list-react`
 * component, rendered from the shared framework-neutral feature cases, must
 * produce the React reference DOM and the same callback and service calls, and
 * every plain export must equal React's. See `@molecule/app-framework-conformance`.
 *
 * `conformance/known-gaps.json` lists cases that do not match yet; it may only
 * shrink. `CONFORMANCE_COMPONENTS=<Component>` narrows a local run.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import { createSvelteAdapter } from '@molecule/app-framework-conformance/adapters/svelte'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { leaderboardListFeature } from '@molecule/app-framework-conformance/features/cases/leaderboard-list'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as Binding from '@molecule/app-svelte'
import * as UI from '@molecule/app-ui-svelte'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const config = { exports: { ...UI, ...Feature }, binding: Binding }
const defaultSlots = createSvelteAdapter(config)
const itemSlots = createSvelteAdapter({
  ...config,
  listChildren: { LeaderboardList: 'items' },
})
const adapter = {
  ...defaultSlots,
  run(...args: Parameters<typeof defaultSlots.run>) {
    const [component, testCase] = args
    const composition = testCase.children?.some(
      (node) =>
        typeof node === 'object' &&
        'component' in node &&
        node.component.startsWith('LeaderboardList'),
    )
    // The existing row cases still exercise the items + row snippet API.
    return (component === 'LeaderboardList' && !composition ? itemSlots : defaultSlots).run(...args)
  },
}

runFeatureConformance('@molecule/app-leaderboard-list-react', adapter, {
  module: Feature,
  cases: leaderboardListFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
