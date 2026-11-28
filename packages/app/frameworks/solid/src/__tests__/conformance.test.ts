// @vitest-environment jsdom
/**
 * Solid binding conformance: every `@molecule/app-react` hook, run from the
 * shared framework-neutral cases under the same services, must produce the
 * React reference results (values after every step, service and callback
 * calls, method outcomes, no subscription left after unmount). See
 * `@molecule/app-framework-conformance`.
 *
 * `conformance/known-gaps.json` lists cases that do not match yet; it may only
 * shrink. `CONFORMANCE_HOOKS=useAuth,useForm` narrows a local run.
 *
 * Uses Solid's browser build (its Node build is SSR-only and cannot mount).
 *
 * @module
 */

vi.mock('solid-js', () => vi.importActual('solid-js/dist/solid.js'))

vi.mock('solid-js/web', () => vi.importActual('solid-js/web/dist/web.js'))

import { vi } from 'vitest'

import { createSolidBindingAdapter } from '@molecule/app-framework-conformance/adapters/solid-bindings'
import {
  type BindingKnownGaps,
  runBindingConformance,
} from '@molecule/app-framework-conformance/bindings'

import * as AiModels from '../ai-models.js'
import * as Chat from '../chat/index.js'
import * as SolidBindings from '../index.js'
import * as Push from '../push.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const solidBindingAdapter = createSolidBindingAdapter({
  exports: { ...SolidBindings, ...AiModels, ...Chat, ...Push },
  binding: { ...SolidBindings, ...Chat },
})

runBindingConformance(solidBindingAdapter, { knownGaps: knownGaps as BindingKnownGaps })
