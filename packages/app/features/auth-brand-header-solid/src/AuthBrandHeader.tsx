/**
 * Solid auth-page brand header — a centered `<div>` wrapper holding a gradient
 * chip + wordmark + tagline.
 *
 * Solid counterpart of `@molecule/app-auth-brand-header-react`'s components —
 * the same props (React names), the same ClassMap tokens, and the same DOM for
 * the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import { ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  AuthBrandHeaderChipProps,
  AuthBrandHeaderProps,
  AuthBrandHeaderTaglineProps,
  AuthBrandHeaderWordmarkProps,
} from './types.js'

/**
 * The gradient material-symbols chip shown above the wordmark. Content passed as
 * children renders inside the chip after its icon.
 *
 * @param props - Component props (see {@link AuthBrandHeaderChipProps}).
 * @returns The chip.
 */
export const AuthBrandHeaderChip: Component<AuthBrandHeaderChipProps> = (props) => {
  const cm = getClassMap()
  const shape = (): 'round' | 'square' => props.chipShape ?? 'round'
  return (
    <div
      class={cm.cn(
        cm.w(12),
        cm.h(12),
        shape() === 'round' ? cm.roundedFull : '',
        cm.flex({ align: 'center', justify: 'center' }),
        cm.sp('mb', 2),
        shape() === 'square' ? cm.authBrandHeaderChipSquare : '',
        props.chipGradient ? '' : cm.bgPrimary,
        cm.authBrandHeaderChipShadow,
        props.className,
      )}
      style={props.chipGradient ? { background: props.chipGradient } : undefined}
    >
      <span
        class={cm.cn(cm.textSize('3xl'), cm.iconGlyphFont, cm.authBrandHeaderChipIcon)}
        style={{ 'font-variation-settings': "'FILL' 1" }}
        aria-hidden="true"
      >
        {props.icon}
      </span>
      {props.children}
    </div>
  )
}

/**
 * The wordmark `<h1>`. Pass the brand name (or bespoke accented nodes) as
 * children; `className` appends to the default `4xl` extra-bold treatment,
 * `color` sets an inline color.
 *
 * @param props - Component props (see {@link AuthBrandHeaderWordmarkProps}).
 * @returns The wordmark.
 */
export const AuthBrandHeaderWordmark: Component<AuthBrandHeaderWordmarkProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component={props.as ?? 'h1'}
      class={cm.cn(cm.textSize('4xl'), cm.authBrandHeaderWordmark, props.className)}
      style={props.color ? { color: props.color } : undefined}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * The tagline `<p>`. Pass the tagline text as children; `className` appends to
 * the default small muted treatment.
 *
 * @param props - Component props (see {@link AuthBrandHeaderTaglineProps}).
 * @returns The tagline.
 */
export const AuthBrandHeaderTagline: Component<AuthBrandHeaderTaglineProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      class={cm.cn(
        cm.textSize('sm'),
        cm.fontWeight('medium'),
        cm.authBrandHeaderTagline,
        props.className,
      )}
    >
      {props.children}
    </p>
  )
}

/**
 * Centered auth-page brand header supporting both composable children and
 * preset mode.
 *
 * @param props - Component props (see {@link AuthBrandHeaderProps}).
 * @returns The brand header.
 */
export const AuthBrandHeader: Component<AuthBrandHeaderProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    // A `<div>`, not `<header>` — several hosts render their own top bar on
    // auth screens; a second `<header>` here reads as a duplicated app bar.
    // This block is brand intro content, not a banner.
    <div class={cm.cn(cm.flex({ direction: 'col', align: 'center', gap: 'sm' }), props.className)}>
      {/* As React's `children ?? preset`: only an absent value selects the preset; an empty
          list (a `<For>` with no rows) renders nothing. */}
      <ResolveNode node={props.children}>
        {(resolved, hasChildren) => (
          <Show when={!hasChildren()} fallback={resolved()}>
            {props.icon ? (
              <AuthBrandHeaderChip
                icon={props.icon}
                chipGradient={props.chipGradient}
                chipShape={props.chipShape}
              />
            ) : null}
            <AuthBrandHeaderWordmark as={props.wordmarkAs} color={props.wordmarkColor}>
              {t(
                'authBrandHeader.appName',
                { appName: props.appName ?? '' },
                { defaultValue: '{{appName}}' },
              )}
            </AuthBrandHeaderWordmark>
            <Show when={Boolean(props.tagline?.trim())}>
              <AuthBrandHeaderTagline>
                {t(
                  'authBrandHeader.tagline',
                  { tagline: props.tagline ?? '' },
                  { defaultValue: '{{tagline}}' },
                )}
              </AuthBrandHeaderTagline>
            </Show>
          </Show>
        )}
      </ResolveNode>
    </div>
  )
}
