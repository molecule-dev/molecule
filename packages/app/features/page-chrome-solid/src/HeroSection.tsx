/**
 * Solid dashboard / landing hero: text column on the left, optional media on
 * the right.
 *
 * Solid counterpart of `@molecule/app-page-chrome-react`'s `HeroSection` — the
 * same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  HeroSectionActionsProps,
  HeroSectionContentProps,
  HeroSectionDescriptionProps,
  HeroSectionEyebrowProps,
  HeroSectionMediaProps,
  HeroSectionProps,
  HeroSectionTitleProps,
} from './types.js'

/**
 * Text column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionContentProps}).
 * @returns The rendered text column.
 */
export const HeroSectionContent: Component<HeroSectionContentProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.stack(4),
        cm.flex1,
        (props.align ?? 'start') === 'center' ? cm.textCenter : undefined,
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Eyebrow line for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionEyebrowProps}).
 * @returns The rendered eyebrow line.
 */
export const HeroSectionEyebrow: Component<HeroSectionEyebrowProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Primary headline (`<h1>`) for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionTitleProps}).
 * @returns The rendered headline.
 */
export const HeroSectionTitle: Component<HeroSectionTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h1
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </h1>
  )
}

/**
 * Supporting description paragraph for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const HeroSectionDescription: Component<HeroSectionDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('lg'), cm.maxW('2xl'), props.className)}
    >
      {props.children}
    </p>
  )
}

/**
 * Call-to-action row for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionActionsProps}).
 * @returns The rendered actions row.
 */
export const HeroSectionActions: Component<HeroSectionActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Media column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionMediaProps}).
 * @returns The rendered media column.
 */
export const HeroSectionMedia: Component<HeroSectionMediaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.shrink0, props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Dashboard / landing hero. Text column on the left, optional media on
 * the right. Alignment defaults to `start` for dashboards; use
 * `align="center"` for marketing-style landing heroes.
 *
 * @param props - Component props (see {@link HeroSectionProps}).
 * @returns The rendered hero section.
 */
export const HeroSection: Component<HeroSectionProps> = (props) => {
  const cm = getClassMap()
  const align = (): 'start' | 'center' => props.align ?? 'start'
  return (
    <ResolveNode node={props.eyebrow}>
      {(eyebrow, hasEyebrow) => (
        <ResolveNode node={props.title}>
          {(title, hasTitle) => (
            <ResolveNode node={props.description}>
              {(description, hasDescription) => (
                <ResolveNode node={props.primaryAction}>
                  {(primary, hasPrimary) => (
                    <ResolveNode node={props.secondaryAction}>
                      {(secondary, hasSecondary) => (
                        <ResolveNode node={props.media}>
                          {(media, hasMedia) => (
                            <ResolveNode node={props.children}>
                              {(extraChildren, hasChildren) => {
                                const hasLegacy = (): boolean =>
                                  hasEyebrow() ||
                                  hasTitle() ||
                                  hasDescription() ||
                                  hasPrimary() ||
                                  hasSecondary() ||
                                  hasMedia()
                                const showLegacy = (): boolean => hasLegacy() || !hasChildren()
                                return (
                                  <section
                                    class={cm.cn(
                                      cm.flex({
                                        align: 'center',
                                        justify: showLegacy() && hasMedia() ? 'between' : 'start',
                                        gap: 'lg',
                                        wrap: 'wrap',
                                      }),
                                      cm.sp('py', 10),
                                      props.className,
                                    )}
                                    data-mol-id={props.dataMolId}
                                  >
                                    <Show when={showLegacy()}>
                                      <div
                                        class={cm.cn(
                                          cm.stack(4),
                                          cm.flex1,
                                          align() === 'center' ? cm.textCenter : undefined,
                                        )}
                                      >
                                        <Show when={hasEyebrow()}>
                                          <div
                                            class={cm.cn(
                                              cm.textSize('sm'),
                                              cm.fontWeight('semibold'),
                                            )}
                                          >
                                            {eyebrow()}
                                          </div>
                                        </Show>
                                        <h1
                                          class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'))}
                                        >
                                          {title()}
                                        </h1>
                                        <Show when={hasDescription()}>
                                          <p class={cm.cn(cm.textSize('lg'), cm.maxW('2xl'))}>
                                            {description()}
                                          </p>
                                        </Show>
                                        <Show when={hasPrimary() || hasSecondary()}>
                                          <div
                                            class={cm.flex({
                                              align: 'center',
                                              gap: 'sm',
                                              wrap: 'wrap',
                                            })}
                                          >
                                            {hasPrimary() ? primary() : null}
                                            {hasSecondary() ? secondary() : null}
                                          </div>
                                        </Show>
                                      </div>
                                      <Show when={hasMedia()}>
                                        <div class={cm.shrink0}>{media()}</div>
                                      </Show>
                                    </Show>
                                    {extraChildren()}
                                  </section>
                                )
                              }}
                            </ResolveNode>
                          )}
                        </ResolveNode>
                      )}
                    </ResolveNode>
                  )}
                </ResolveNode>
              )}
            </ResolveNode>
          )}
        </ResolveNode>
      )}
    </ResolveNode>
  )
}
