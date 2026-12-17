/**
 * The default mentions provider: `parse()`, `extractHandles()` and `render()`.
 *
 * @module
 */

import type { MentionsProvider } from '@molecule/api-mentions'

import { extractHandles, parse } from './parse.js'
import { render } from './render.js'

export { extractHandles, parse, render }

/**
 * The default mentions provider, for `setProvider()` from `@molecule/api-mentions`.
 */
export const provider: MentionsProvider = { name: 'default', parse, extractHandles, render }
