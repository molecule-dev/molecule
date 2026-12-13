// @vitest-environment jsdom
/**
 * Solid conformance of `@molecule/app-pull-to-refresh-solid`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import { createSolidAdapter } from '@molecule/app-framework-conformance/adapters/solid'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { pullToRefreshFeature } from '@molecule/app-framework-conformance/features/cases/pull-to-refresh'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as Binding from '@molecule/app-solid'
import * as UI from '@molecule/app-ui-solid'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const adapter = createSolidAdapter({ exports: { ...UI, ...Feature }, binding: Binding })

runFeatureConformance('@molecule/app-pull-to-refresh-react', adapter, {
  module: Feature,
  cases: pullToRefreshFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
