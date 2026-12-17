// @vitest-environment jsdom
/**
 * Angular conformance of `@molecule/app-phone-verification-angular`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import * as Binding from '@molecule/app-angular'
import { createAngularAdapter } from '@molecule/app-framework-conformance/adapters/angular'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { phoneVerificationFeature } from '@molecule/app-framework-conformance/features/cases/phone-verification'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as UI from '@molecule/app-ui-angular'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const adapter = createAngularAdapter({ exports: { ...UI, ...Feature }, binding: Binding })

runFeatureConformance('@molecule/app-phone-verification-react', adapter, {
  module: Feature,
  cases: phoneVerificationFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
