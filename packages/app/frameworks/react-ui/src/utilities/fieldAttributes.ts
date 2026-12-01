import { useId } from 'react'

import type { InputProps } from '@molecule/app-ui'

/** Joins the field's visible message to any descriptions the caller supplied. */
export function describedBy(
  existing: string | undefined,
  message: string | undefined,
): string | undefined {
  const ids = new Set(existing?.split(/\s+/).filter(Boolean))
  if (message) ids.add(message)
  return [...ids].join(' ') || undefined
}

/** Attributes shared by labeled inputs, textareas and selects. */
export function useFieldAttributes(
  props: Pick<
    InputProps,
    'id' | 'name' | 'label' | 'error' | 'hint' | 'aria-invalid' | 'aria-describedby'
  >,
): { id: string; 'aria-invalid': boolean; 'aria-describedby': string | undefined } {
  const generated = useId()
  // A bare named control can be the target of an external label.
  const id = props.id || (!props.label && !props.error && !props.hint && props.name) || generated
  const message = props.error ? `${id}-error` : props.hint ? `${id}-hint` : undefined
  return {
    id,
    'aria-invalid': !!props.error || (props['aria-invalid'] ?? false),
    'aria-describedby': describedBy(props['aria-describedby'], message),
  }
}
