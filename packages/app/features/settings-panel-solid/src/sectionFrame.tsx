/**
 * Internal shared section card and collapsible chrome.
 *
 * @module
 */

import { createSignal, createUniqueId, type JSX, Show } from 'solid-js'

import { resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Icon } from '@molecule/app-ui-solid'

import type { SettingsSectionProps } from './types.js'

/** Internal frame props extending {@link SettingsSectionProps} with a private header addon slot. */
export interface SettingsSectionFrameProps extends SettingsSectionProps {
  /** Internal inline content beside the title (e.g. saving spinner or item count). */
  headerAddon?: JSX.Element
}

/**
 * Internal shared section card + collapsible chrome used by {@link SettingsSection}
 * and built-in sections that show an inline spinner or device count beside the heading.
 *
 * @param props - Section props plus optional internal header addon.
 * @returns The rendered `<section>` element.
 */
export function SettingsSectionFrame(props: SettingsSectionFrameProps = {}): JSX.Element {
  const cm = getClassMap()
  const generatedHeadingId = createUniqueId()
  const contentId = createUniqueId()
  const resolvedHeadingId = (): string | undefined =>
    props.headingId ?? (props.title ? generatedHeadingId : undefined)
  const [internalOpen, setInternalOpen] = createSignal(props.defaultOpen ?? true)
  const isOpen = (): boolean => (props.collapsible ? (props.open ?? internalOpen()) : true)

  const handleToggle = (): void => {
    const next = !isOpen()
    if (props.open === undefined) setInternalOpen(next)
    props.onOpenChange?.(next)
  }

  const cardClass = (): string | undefined =>
    (props.variant ?? 'card') === 'card'
      ? cm.cn(cm.borderWidth(1), cm.borderColor('border'), cm.cornerRadius('xl'), cm.sp('p', 4))
      : undefined

  const canCollapse = (): boolean => Boolean(props.collapsible) && Boolean(props.title)
  const resolvedHeaderAddon = resolveNode(() => props.headerAddon)
  const hasHeaderAddon = (): boolean => resolvedHeaderAddon.toArray().length > 0

  return (
    <section
      class={cm.cn(cardClass(), props.className) || undefined}
      aria-labelledby={props.title && resolvedHeadingId() ? resolvedHeadingId() : undefined}
      data-mol-id={props.dataMolId}
    >
      <Show when={props.title}>
        <Show
          when={canCollapse()}
          fallback={
            <Show
              when={hasHeaderAddon()}
              fallback={
                <h3 id={resolvedHeadingId()} class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
                  {props.title}
                </h3>
              }
            >
              <Flex align="center" justify="between" gap="sm" className={cm.sp('mb', 3)}>
                <h3 id={resolvedHeadingId()} class={cm.cn(cm.sectionHeading)}>
                  {props.title}
                </h3>
                {resolvedHeaderAddon()}
              </Flex>
            </Show>
          }
        >
          <Flex align="center" justify="between" gap="sm">
            <button
              type="button"
              onClick={handleToggle}
              aria-expanded={isOpen()}
              aria-controls={contentId}
              data-mol-id={props.dataMolId ? `${props.dataMolId}-toggle` : undefined}
              class={cm.cn(
                cm.flex({ align: 'center', gap: 'sm' }),
                cm.flex1,
                cm.minW(0),
                cm.sp('px', 2),
                cm.sp('py', 1),
                cm.sp('mx', -2),
                cm.sp('my', -1),
                cm.cornerRadius('lg'),
                cm.bgColor('transparent'),
                cm.borderWidth(0),
                cm.textAlign('left'),
                cm.cursorPointer,
                cm.transition('colors'),
                cm.when({ on: 'hover' }).bgColor('surface-secondary'),
                cm.when({ on: 'focus-visible' }).bgColor('surface-secondary'),
              )}
            >
              <h3 id={resolvedHeadingId()} class={cm.cn(cm.sectionHeading, cm.minW(0))}>
                {props.title}
              </h3>
              <Icon
                name={isOpen() ? 'chevron-down' : 'chevron-right'}
                size={16}
                aria-hidden
                className={cm.cn(cm.sp('ml', 'auto'), cm.shrink0, cm.textMuted)}
              />
            </button>
            {resolvedHeaderAddon()}
          </Flex>
        </Show>
      </Show>

      <Show when={canCollapse() && !isOpen() && props.summary}>
        <div class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1.5))}>{props.summary}</div>
      </Show>

      <Show
        when={canCollapse()}
        fallback={
          <>
            <Show when={props.description}>
              <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>
                {props.description}
              </p>
            </Show>
            {props.children}
          </>
        }
      >
        <div
          id={contentId}
          role="region"
          aria-labelledby={resolvedHeadingId()}
          aria-hidden={!isOpen() || undefined}
          class={cm.sp('mt', 3)}
          style={isOpen() ? undefined : { display: 'none' }}
        >
          <Show when={props.description}>
            <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>
              {props.description}
            </p>
          </Show>
          {props.children}
        </div>
      </Show>
    </section>
  )
}
