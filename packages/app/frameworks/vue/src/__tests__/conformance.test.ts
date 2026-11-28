// @vitest-environment jsdom
/**
 * Vue binding conformance: every `@molecule/app-react` hook, run from the
 * shared framework-neutral cases under the same services, must produce the
 * React reference results (values after every step, service and callback
 * calls, method outcomes, no subscription left after unmount). See
 * `@molecule/app-framework-conformance`.
 *
 * `conformance/known-gaps.json` lists cases that do not match yet; it may only
 * shrink. `CONFORMANCE_HOOKS=useAuth,useForm` narrows a local run.
 *
 * @module
 */

import { createVueBindingAdapter } from '@molecule/app-framework-conformance/adapters/vue-bindings'
import {
  type BindingKnownGaps,
  runBindingConformance,
} from '@molecule/app-framework-conformance/bindings'

import * as AiModels from '../ai-models.js'
import * as Chat from '../chat/index.js'
import * as VueBindings from '../index.js'
import * as Push from '../push.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const vueBindingAdapter = createVueBindingAdapter({
  exports: { ...VueBindings, ...AiModels, ...Chat, ...Push },
  binding: { ...VueBindings, ...Chat },
})

runBindingConformance(vueBindingAdapter, { knownGaps: knownGaps as BindingKnownGaps })
