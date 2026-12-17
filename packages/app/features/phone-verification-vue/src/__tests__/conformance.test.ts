// @vitest-environment jsdom
/**
 * Vue conformance of `@molecule/app-phone-verification-vue`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import { createVueAdapter } from '@molecule/app-framework-conformance/adapters/vue'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { phoneVerificationFeature } from '@molecule/app-framework-conformance/features/cases/phone-verification'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as UI from '@molecule/app-ui-vue'
import * as Binding from '@molecule/app-vue'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const adapter = createVueAdapter({ exports: { ...UI, ...Feature }, binding: Binding })

runFeatureConformance('@molecule/app-phone-verification-react', adapter, {
  module: Feature,
  cases: phoneVerificationFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
