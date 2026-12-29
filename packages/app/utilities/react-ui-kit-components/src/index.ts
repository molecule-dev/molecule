/**
 * The component trees shared by the React and React Native UI kits.
 *
 * @example
 * ```typescript
 * import { createKit, type KitHosts } from '@molecule/app-react-ui-kit-components'
 *
 * export function buildUiKit(hosts: KitHosts) {
 *   const { Alert, Avatar, Checkbox, Select, Switch, Tabs, Toast } = createKit(hosts)
 *   return { Alert, Avatar, Checkbox, Select, Switch, Tabs, Toast }
 * }
 * ```
 *
 * @remarks Render these components through the public UI kit for your app. Each kit binds
 * the same trees to its renderer's elements, form controls, and overlay platform.
 *
 * @module
 */

export type { ReactSelectProps } from './components/Select.js'
export * from './hosts.js'
export * from './kit.js'
export * from './types.js'
