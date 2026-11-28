// @vitest-environment jsdom
/**
 * Svelte binding conformance: every `@molecule/app-react` hook, run from the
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

import { createSvelteBindingAdapter } from '@molecule/app-framework-conformance/adapters/svelte-bindings'
import {
  type BindingKnownGaps,
  runBindingConformance,
} from '@molecule/app-framework-conformance/bindings'

import * as AiModels from '../ai-models.js'
import * as Chat from '../chat/index.js'
import * as SvelteBindings from '../index.js'
import * as Push from '../push.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const svelteBindingAdapter = createSvelteBindingAdapter({
  exports: { ...SvelteBindings, ...AiModels, ...Chat, ...Push },
  binding: { ...SvelteBindings, ...Chat },
})

runBindingConformance(svelteBindingAdapter, { knownGaps: knownGaps as BindingKnownGaps })
