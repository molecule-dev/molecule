/**
 * Solid destructive-action section card.
 *
 * Solid counterpart of `@molecule/app-danger-zone-react`'s
 * `DangerZoneSection` — the same props (React names), the same DOM for the
 * same input: a Card with the title, the description, optional extra content
 * and the action button on the right (error/danger accent).
 *
 * @module
 */

import { type JSX, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-solid'

import type {
  DangerZoneSectionActionsProps,
  DangerZoneSectionDescriptionProps,
  DangerZoneSectionHeaderProps,
  DangerZoneSectionProps,
  DangerZoneSectionTitleProps,
} from './types.js'

/**
 * Header region for a composed {@link DangerZoneSection}.
 *
 * @param props - Component props (see {@link DangerZoneSectionHeaderProps}).
 * @returns The rendered header element.
 */
export function DangerZoneSectionHeader(props: DangerZoneSectionHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <header data-mol-id={props.dataMolId} class={cm.cn(cm.stack(1 as const), props.className)}>
      {props.children}
    </header>
  )
}

/**
 * Heading for a composed {@link DangerZoneSection}.
 *
 * @param props - Component props (see {@link DangerZoneSectionTitleProps}).
 * @returns The rendered heading element.
 */
export function DangerZoneSectionTitle(props: DangerZoneSectionTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Description text for a composed {@link DangerZoneSection}.
 *
 * @param props - Component props (see {@link DangerZoneSectionDescriptionProps}).
 * @returns The rendered paragraph element.
 */
export function DangerZoneSectionDescription(
  props: DangerZoneSectionDescriptionProps,
): JSX.Element {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('sm'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Right-aligned action row for a composed {@link DangerZoneSection}.
 *
 * @param props - Component props (see {@link DangerZoneSectionActionsProps}).
 * @returns The rendered actions row.
 */
export function DangerZoneSectionActions(props: DangerZoneSectionActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.flex({ justify: 'end' }), props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Card-wrapped section for destructive actions — delete account, reset data,
 * revoke access. Uses the error/danger accent color and puts the action on
 * the right. While `loading` is true the button disables and shows a loading
 * glyph.
 *
 * @param props - Component props (see {@link DangerZoneSectionProps}).
 * @returns The rendered section.
 */
export function DangerZoneSection(props: DangerZoneSectionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Card className={props.className} data-mol-id={props.dataMolId}>
      <div class={cm.stack(3)}>
        <ResolveNode node={props.title}>
          {(title, hasTitle) => (
            <ResolveNode node={props.description}>
              {(description, hasDescription) => (
                <Show when={hasTitle() || hasDescription()}>
                  <header class={cm.stack(1 as const)}>
                    <h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>{title()}</h3>
                    <p class={cm.textSize('sm')}>{description()}</p>
                  </header>
                </Show>
              )}
            </ResolveNode>
          )}
        </ResolveNode>
        {props.children}
        <ResolveNode node={props.actionLabel}>
          {(actionLabel, hasActionLabel) => (
            <Show when={hasActionLabel() || props.onAction !== undefined || props.loading === true}>
              <div class={cm.flex({ justify: 'end' })}>
                <Button
                  variant="solid"
                  color="error"
                  onClick={props.onAction}
                  disabled={props.disabled || props.loading}
                >
                  {props.loading ? '…' : actionLabel()}
                </Button>
              </div>
            </Show>
          )}
        </ResolveNode>
      </div>
    </Card>
  )
}
