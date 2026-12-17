// @vitest-environment jsdom
/**
 * Svelte conformance of `@molecule/app-phone-verification-svelte`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'

import { createSvelteAdapter } from '@molecule/app-framework-conformance/adapters/svelte'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { phoneVerificationFeature } from '@molecule/app-framework-conformance/features/cases/phone-verification'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as Binding from '@molecule/app-svelte'
import * as UI from '@molecule/app-ui-svelte'

import * as Feature from '../index.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const adapter = createSvelteAdapter({ exports: { ...UI, ...Feature }, binding: Binding })

runFeatureConformance('@molecule/app-phone-verification-react', adapter, {
  module: Feature,
  cases: phoneVerificationFeature,
  knownGaps: knownGaps as UIKnownGaps,
})
