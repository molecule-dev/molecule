/**
 * React Native entry point for the default kanban provider.
 *
 * Hermes in React Native 0.79 does not supply structuredClone. Keep the
 * selected polyfill in the device entry so web apps keep their own global.
 *
 * @module
 */

import structuredClone from 'core-js/actual/structured-clone.js'

import { createProviderFactory } from './provider.js'

/** Creates a default kanban provider with structured card snapshots on React Native. */
export const createDefaultProvider = createProviderFactory(structuredClone)

/** Default kanban provider instance for React Native. */
export const provider = createDefaultProvider()

export type { DefaultKanbanConfig } from './types.js'
