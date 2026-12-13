// @vitest-environment jsdom
/**
 * Vue conformance of `@molecule/app-pull-to-refresh-vue`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import { createVueAdapter } from '@molecule/app-framework-conformance/adapters/vue'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { pullToRefreshFeature } from '@molecule/app-framework-conformance/features/cases/pull-to-refresh'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as UI from '@molecule/app-ui-vue'
import * as Binding from '@molecule/app-vue'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const adapter = createVueAdapter({ exports: { ...UI, ...Feature }, binding: Binding })

runFeatureConformance('@molecule/app-pull-to-refresh-react', adapter, {
  module: Feature,
  cases: pullToRefreshFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
