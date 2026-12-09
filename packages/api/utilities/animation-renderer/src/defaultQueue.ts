import type { RenderQueue } from './queue.js'

/** The singleton queue also serves the framework-neutral download handler. */
export const defaultAnimationQueue: { current?: RenderQueue } = {}
