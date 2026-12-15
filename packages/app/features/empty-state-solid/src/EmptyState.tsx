import { type Component, type JSX, Match, Show, Switch } from 'solid-js'

import { PresentWhileNode, ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  EmptyStateActionsProps,
  EmptyStateDescriptionProps,
  EmptyStateIconProps,
  EmptyStateProps,
  EmptyStateTitleProps,
} from './types.js'

/** Selected-view content stays together, without changing the extendable public interface. */
type SelectedViewEmptyStateProps = Omit<
  EmptyStateProps,
  'title' | 'description' | 'action' | 'view'
> & {
  /** The selected view's translated message and required recovery element. */
  view: {
    /** The selected view's translated heading. */
    title: Required<EmptyStateProps>['title']
    /** The selected view's supporting description. */
    description?: EmptyStateProps['description']
    /** The selected view's recovery element — a router link or a button. */
    action: Required<EmptyStateProps>['action']
  }
  /** A selected view has no generic title beside it. */
  title?: never
  /** A selected view has no generic description beside it. */
  description?: never
  /** A selected view has no generic action beside it. */
  action?: never
}

/**
 * Circular icon badge for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateIconProps}).
 * @returns The rendered icon badge.
 */
export const EmptyStateIcon: Component<EmptyStateIconProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        props.size === 'sm' ? cm.w(8) : props.size === 'md' ? cm.w(12) : cm.w(20),
        props.size === 'sm' ? cm.h(8) : props.size === 'md' ? cm.h(12) : cm.h(20),
        cm.roundedFull,
        cm.flex({ align: 'center', justify: 'center' }),
        props.size === 'sm'
          ? cm.sp('mb', 2)
          : props.size === 'md'
            ? cm.sp('mb', 4)
            : cm.sp('mb', 6),
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Heading element for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateTitleProps}).
 * @returns The rendered heading.
 */
export const EmptyStateTitle: Component<EmptyStateTitleProps> = (props) => {
  const cm = getClassMap()
  const classes = (): string =>
    cm.cn(
      props.size === 'sm'
        ? cm.textSize('sm')
        : props.size === 'md'
          ? cm.textSize('lg')
          : cm.textSize('2xl'),
      props.size === 'sm' || props.size === 'md'
        ? cm.fontWeight('semibold')
        : cm.fontWeight('bold'),
      props.size === 'sm' || props.size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
      props.className,
    )
  return (
    <Switch
      fallback={
        <h3 data-mol-id={props.dataMolId} class={classes()}>
          {props.children}
        </h3>
      }
    >
      <Match when={props.headingLevel === 2}>
        <h2 data-mol-id={props.dataMolId} class={classes()}>
          {props.children}
        </h2>
      </Match>
      <Match when={props.headingLevel === 4}>
        <h4 data-mol-id={props.dataMolId} class={classes()}>
          {props.children}
        </h4>
      </Match>
      <Match when={props.headingLevel === 5}>
        <h5 data-mol-id={props.dataMolId} class={classes()}>
          {props.children}
        </h5>
      </Match>
      <Match when={props.headingLevel === 6}>
        <h6 data-mol-id={props.dataMolId} class={classes()}>
          {props.children}
        </h6>
      </Match>
    </Switch>
  )
}

/**
 * Supporting description paragraph for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export const EmptyStateDescription: Component<EmptyStateDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p data-mol-id={props.dataMolId} class={cm.cn(cm.maxW('md'), props.className)}>
      {props.children}
    </p>
  )
}

/**
 * Actions wrapper for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateActionsProps}).
 * @returns The rendered actions wrapper.
 */
export const EmptyStateActions: Component<EmptyStateActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.sp('mt', 4), props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Generic centred empty-state panel for lists, feeds, boards, and tables.
 *
 * Renders a vertical stack of [icon, title, description, action]. Typography
 * and spacing come from the wired ClassMap; per-app accent chrome (dashed
 * borders, tinted backgrounds, gradient CTAs) is passed via `className` on the
 * outer element.
 *
 * This is the Solid counterpart of `@molecule/app-empty-state-react`'s
 * `EmptyState`: the same props (React names), the same ClassMap tokens, and the
 * same DOM for the same input.
 *
 * @param props - Component props (see {@link EmptyStateProps}).
 * @returns The rendered empty state.
 */
export const EmptyState: Component<EmptyStateProps | SelectedViewEmptyStateProps> = (props) => {
  const cm = getClassMap()
  const headingClasses = (): string =>
    cm.cn(
      props.size === 'sm'
        ? cm.textSize('sm')
        : props.size === 'md'
          ? cm.textSize('lg')
          : cm.textSize('2xl'),
      props.size === 'sm' || props.size === 'md'
        ? cm.fontWeight('semibold')
        : cm.fontWeight('bold'),
      props.size === 'sm' || props.size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
    )
  const descriptionMb = (hasAction: boolean): string =>
    hasAction
      ? props.size === 'sm'
        ? cm.sp('mb', 3)
        : props.size === 'md'
          ? cm.sp('mb', 4)
          : cm.sp('mb', 6)
      : cm.sp('mb', 0)
  const titleContent = (): JSX.Element => (props.view ? props.view.title : props.title)
  return (
    <section
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
        cm.textCenter,
        props.size === 'sm' ? cm.sp('p', 4) : props.size === 'md' ? cm.sp('p', 6) : cm.sp('p', 12),
        props.className,
      )}
    >
      <ResolveNode node={props.children}>
        {(extraChildren, hasChildren) => (
          <>
            <Show
              when={
                !hasChildren() ||
                Boolean(props.view) ||
                'icon' in props ||
                'title' in props ||
                'description' in props ||
                'action' in props
              }
            >
              <PresentWhileNode node={props.icon}>
                {(icon) => (
                  <div
                    class={cm.cn(
                      props.size === 'sm' ? cm.w(8) : props.size === 'md' ? cm.w(12) : cm.w(20),
                      props.size === 'sm' ? cm.h(8) : props.size === 'md' ? cm.h(12) : cm.h(20),
                      cm.roundedFull,
                      cm.flex({ align: 'center', justify: 'center' }),
                      props.size === 'sm'
                        ? cm.sp('mb', 2)
                        : props.size === 'md'
                          ? cm.sp('mb', 4)
                          : cm.sp('mb', 6),
                      props.iconWrapperClassName,
                    )}
                  >
                    {icon()}
                  </div>
                )}
              </PresentWhileNode>
              <Switch fallback={<h3 class={headingClasses()}>{titleContent()}</h3>}>
                <Match when={props.headingLevel === 2}>
                  <h2 class={headingClasses()}>{titleContent()}</h2>
                </Match>
                <Match when={props.headingLevel === 4}>
                  <h4 class={headingClasses()}>{titleContent()}</h4>
                </Match>
                <Match when={props.headingLevel === 5}>
                  <h5 class={headingClasses()}>{titleContent()}</h5>
                </Match>
                <Match when={props.headingLevel === 6}>
                  <h6 class={headingClasses()}>{titleContent()}</h6>
                </Match>
              </Switch>
              {props.view ? (
                <>
                  {props.view.description && (
                    <p class={cm.cn(cm.maxW('md'), descriptionMb(Boolean(props.view.action)))}>
                      {props.view.description}
                    </p>
                  )}
                  {props.view.action}
                </>
              ) : (
                <ResolveNode node={props.description}>
                  {(description, hasDescription) => (
                    <ResolveNode node={props.action}>
                      {(action, hasAction) => (
                        <>
                          <Show when={hasDescription()}>
                            <p class={cm.cn(cm.maxW('md'), descriptionMb(hasAction()))}>
                              {description()}
                            </p>
                          </Show>
                          {action()}
                        </>
                      )}
                    </ResolveNode>
                  )}
                </ResolveNode>
              )}
            </Show>
            {extraChildren()}
          </>
        )}
      </ResolveNode>
    </section>
  )
}
