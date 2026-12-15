import { type Component, For, Show } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  AppShellFooterActionsProps,
  AppShellFooterBrandProps,
  AppShellFooterCopyrightProps,
  AppShellFooterLinksProps,
  AppShellFooterProps,
} from './types.js'

/** The left-side brand / copyright container of an {@link AppShellFooter}. */
export const AppShellFooterBrand: Component<AppShellFooterBrandProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** The copyright notice inside an {@link AppShellFooterBrand}. */
export const AppShellFooterCopyright: Component<AppShellFooterCopyrightProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('xs'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** The footer links navigation region of an {@link AppShellFooter}. */
export const AppShellFooterLinks: Component<AppShellFooterLinksProps> = (props) => {
  const { t } = useTranslation()
  const cm = getClassMap()
  const navLabel = (): string => t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })
  return (
    <nav
      aria-label={navLabel()}
      class={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </nav>
  )
}

/** The right-side actions container of an {@link AppShellFooter}. */
export const AppShellFooterActions: Component<AppShellFooterActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Bottom page footer shell. All content is optional — apps mix and match
 * logo / copyright / links / right-slot as the design demands.
 *
 * This is the Solid counterpart of `@molecule/app-nav-chrome-react`: the
 * same props (React names), the same ClassMap tokens, and the same DOM for
 * the same input.
 *
 * @param props - Component props (see {@link AppShellFooterProps}).
 * @returns The rendered footer.
 */
export const AppShellFooter: Component<AppShellFooterProps> = (props) => {
  const { t } = useTranslation()
  const cm = getClassMap()
  const content = resolveNode(() => props.children)
  const logoNode = resolveNode(() => props.logo)
  const copyrightNode = resolveNode(() => props.copyright)
  const links = (): NonNullable<AppShellFooterProps['links']> => props.links ?? []
  const showLegacyBrand = (): boolean =>
    !rendersNode(content()) || rendersNode(logoNode()) || rendersNode(copyrightNode())
  /** The links nav region's accessible name (locale-reactive). */
  const navLabel = (): string => t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })

  return (
    <footer
      class={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
        cm.sp('px', 4),
        cm.sp('py', 4),
        props.className,
      )}
    >
      <Show when={showLegacyBrand()}>
        <div class={cm.flex({ align: 'center', gap: 'sm' })}>
          {logoNode()}
          <PresentWhileNode node={copyrightNode()}>
            {(copyright) => <span class={cm.textSize('xs')}>{copyright()}</span>}
          </PresentWhileNode>
        </div>
      </Show>
      {links().length > 0 && (
        <nav aria-label={navLabel()} class={cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })}>
          <For each={links()}>
            {(l) => (
              <a href={l.to ?? '#'} class={cm.cn(cm.textSize('sm'), cm.link)}>
                {l.label}
              </a>
            )}
          </For>
        </nav>
      )}
      {props.right}
      {content()}
    </footer>
  )
}
