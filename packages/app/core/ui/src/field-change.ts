/**
 * Change events for text and select fields.
 * @module
 */
import type { KitEvent } from './types.js'

/** Both targets expose the field's string value during the callback. */
export interface KitFieldChangeEvent extends KitEvent {
  /** The edited field, or its value snapshot on a device. */
  readonly target: EventTarget & { value: string }
  /** The field handling the change. */
  readonly currentTarget: KitFieldChangeEvent['target']
}

/**
 * Narrows a raw event delivered directly by a text or select field.
 * @param event - The event received by the field's listener.
 * @returns Whether both targets are the field and expose its string value.
 */
export function isFieldChangeEvent(event: KitEvent): event is KitFieldChangeEvent {
  const { target } = event
  return (
    target !== null &&
    target === event.currentTarget &&
    'value' in target &&
    typeof target.value === 'string'
  )
}
