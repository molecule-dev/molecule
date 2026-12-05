// @vitest-environment jsdom
/**
 * Angular conformance of `@molecule/app-settings-panel-angular`: every `@molecule/app-settings-panel-react`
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

import * as Binding from '@molecule/app-angular'
import { createAngularAdapter } from '@molecule/app-framework-conformance/adapters/angular'
import { runFeatureConformance } from '@molecule/app-framework-conformance/features'
import { settingsPanelFeature } from '@molecule/app-framework-conformance/features/cases/settings-panel'
import type { UIKnownGaps } from '@molecule/app-framework-conformance/ui'
import * as Push from '@molecule/app-push'
import * as UI from '@molecule/app-ui-angular'

import * as Feature from '../index.js'
import * as Notifications from '../notifications.js'
import knownGaps from './conformance/known-gaps.json' with { type: 'json' }

const Surface = { ...Feature, ...Notifications }
const adapter = createAngularAdapter({ exports: { ...UI, ...Surface }, binding: Binding })

runFeatureConformance('@molecule/app-settings-panel-react', adapter, {
  module: Surface,
  cases: settingsPanelFeature,
  knownGaps: knownGaps as UIKnownGaps,
  sharedModules: { '@molecule/app-push': Push },
})
