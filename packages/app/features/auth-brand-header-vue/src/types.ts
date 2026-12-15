/**
 * Types for the Vue auth-page brand header.
 *
 * Vue counterpart of `@molecule/app-auth-brand-header-react`'s prop types: the
 * same prop names, with node-valued props typed as Vue children.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/**
 * Props accepted by the {@link AuthBrandHeaderChip} component.
 */
export interface AuthBrandHeaderChipProps {
  /** Material-symbol icon name shown inside the chip. */
  icon: string
  /**
   * CSS background value for the chip — typically a `linear-gradient(...)`.
   * Falls back to the wired ClassMap's `bg-primary` token when omitted, so
   * the chip's white icon glyph always has a colored backdrop.
   */
  chipGradient?: string
  /** Chip corner shape. `'round'` = `rounded-full`, `'square'` = `rounded-2xl`. */
  chipShape?: 'round' | 'square'
  /** Extra classes appended to the chip. */
  className?: string
  /**
   * Content rendered inside the chip after its icon (a badge, an overlay, …).
   * Pass it as the default slot (the Vue idiom) or as the `children` prop.
   */
  children?: VNodeChild
}

/**
 * Props accepted by the {@link AuthBrandHeaderWordmark} component.
 */
export interface AuthBrandHeaderWordmarkProps {
  /**
   * The wordmark content. Pass it as the default slot (the Vue idiom) or as
   * the `children` prop — both work.
   */
  children?: VNodeChild
  /** HTML element to render for the wordmark. Defaults to `'h1'`. */
  as?: 'h1' | 'h2' | 'p' | 'span'
  /** Inline color for the wordmark element. */
  color?: string
  /** Extra classes appended to the default wordmark chrome. */
  className?: string
}

/**
 * Props accepted by the {@link AuthBrandHeaderTagline} component.
 */
export interface AuthBrandHeaderTaglineProps {
  /**
   * The tagline content. Pass it as the default slot (the Vue idiom) or as
   * the `children` prop — both work.
   */
  children?: VNodeChild
  /** Extra classes appended to the default tagline `<p>` chrome. */
  className?: string
}

/**
 * Props accepted by the {@link AuthBrandHeader} component.
 *
 * Pass `children` (the default slot) to compose the header from
 * {@link AuthBrandHeaderChip} / {@link AuthBrandHeaderWordmark} /
 * {@link AuthBrandHeaderTagline} (or bespoke nodes). Omit it to use preset
 * mode — the `appName` / `tagline` / `icon` props render the default chip +
 * wordmark + tagline.
 */
export interface AuthBrandHeaderProps {
  /**
   * Composed header content (the default slot). When set, the preset props
   * below are ignored and the content renders inside the centered wrapper
   * `<div>`.
   */
  children?: VNodeChild
  /** Extra classes appended to the wrapper `<div>`. */
  className?: string
  /** Brand name for the default wordmark. */
  appName?: string
  /** Tagline for the default tagline line. */
  tagline?: string
  /** Material-symbol icon name for the default chip (omit for no chip). */
  icon?: string
  /** CSS background for the default chip. */
  chipGradient?: string
  /** Default chip corner shape. */
  chipShape?: 'round' | 'square'
  /** Inline color for the default wordmark element. */
  wordmarkColor?: string
  /** HTML element for the default wordmark. Defaults to `'h1'`. */
  wordmarkAs?: 'h1' | 'h2' | 'p' | 'span'
}
