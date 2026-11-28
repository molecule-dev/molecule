import type { ComponentType } from 'react'

/**
 * The React Native view paired with a bond's session factory.
 * Use the same session type for the factory result and the view's `session` prop.
 */
export interface NativeSessionView<Session> {
  /** Renders the existing session in the React Native tree. */
  readonly View: ComponentType<{ session: Session }>
}
