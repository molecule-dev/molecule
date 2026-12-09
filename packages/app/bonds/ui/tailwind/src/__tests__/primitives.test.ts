/**
 * Tests for the style primitives of the Tailwind class map: the class each typed call writes,
 * what reading a class back gives, what an argument a member does not take does, and that the
 * Tailwind build knows every class the primitives can emit.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compile } from 'tailwindcss'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StyleCondition, UIClassMapPrimitives } from '@molecule/app-ui'

import { classMap } from '../classMap.js'
import { emitPrimitive, parsePrimitive, primitiveReadings, sampleCalls } from '../primitives.js'
import { PRIMITIVE_SPECS, SPACING_STEP_NAMES } from '../primitiveSpecs.js'
import { DRAWS_NOTHING } from '../rewrite.js'

// A colour, a font family and a style this app adds, as an app declares the ones it uses.
declare module '@molecule/app-ui' {
  interface AppColors {
    'tile-absent': true
  }
  interface AppFonts {
    Inter: true
    handwriting: true
  }
  interface AppStyles {
    'dot-grid': true
  }
}

/** A call of a primitive, and the class it writes. */
interface Golden {
  readonly call: (p: UIClassMapPrimitives) => string
  readonly className: string
}

/**
 * Every member with a call the interface accepts. The calls are checked against the interface,
 * so a parameter the interface changes fails here until the table writes the new value.
 */
const GOLDEN: readonly Golden[] = [
  // Colour

  { call: (p) => p.textColor('primary'), className: 'text-primary' },
  // The standard palette, a colour the app adds, and a CSS variable.
  { call: (p) => p.bgColor('emerald-500'), className: 'bg-emerald-500' },
  { call: (p) => p.textColor('slate-400', 70), className: 'text-slate-400/70' },
  { call: (p) => p.bgColor('tile-absent'), className: 'bg-tile-absent' },
  { call: (p) => p.bgColor({ var: '--chart-color' }), className: 'bg-[var(--chart-color)]' },
  { call: (p) => p.bgColor({ var: '--panel' }, 60), className: 'bg-[var(--panel)]/60' },
  // With the colour shown where the variable is set to nothing.
  {
    call: (p) => p.textColor({ var: '--color-on-warning', fallback: '#2a1c00' }),
    className: 'text-[var(--color-on-warning,#2a1c00)]',
  },
  {
    call: (p) => p.bgColor({ var: '--color-panel', fallback: 'surface' }),
    className: 'bg-[var(--color-panel,var(--color-surface))]',
  },
  {
    call: (p) => p.bgColor({ var: '--color-lowest', fallback: 'white' }),
    className: 'bg-[var(--color-lowest,white)]',
  },
  { call: (p) => p.borderColor({ var: '--line' }, 'top'), className: 'border-t-[var(--line)]' },
  { call: (p) => p.gradientFrom({ var: '--brand-from' }), className: 'from-[var(--brand-from)]' },
  { call: (p) => p.textColor('primary', 50), className: 'text-primary/50' },
  { call: (p) => p.textColor('white'), className: 'text-white' },
  { call: (p) => p.textColor('black'), className: 'text-black' },
  { call: (p) => p.textColor('transparent'), className: 'text-transparent' },
  { call: (p) => p.textColor('current'), className: 'text-current' },
  { call: (p) => p.bgColor('on-primary'), className: 'bg-on-primary' },
  { call: (p) => p.textColor('tile-absent'), className: 'text-tile-absent' },
  // A colour written out, as a hex number.
  { call: (p) => p.textColor('#1a1a2e'), className: 'text-[#1a1a2e]' },
  { call: (p) => p.borderColor('error'), className: 'border-error' },
  { call: (p) => p.borderColor('error', 'bottom'), className: 'border-b-error' },
  { call: (p) => p.borderColor('primary', 'x', 30), className: 'border-x-primary/30' },
  { call: (p) => p.ringColor('primary'), className: 'ring-primary' },
  { call: (p) => p.ringOffsetColor('primary'), className: 'ring-offset-primary' },
  { call: (p) => p.outlineColor('primary'), className: 'outline-primary' },
  { call: (p) => p.shadowColor('primary', 20), className: 'shadow-primary/20' },
  { call: (p) => p.dividerColor('outline'), className: 'divide-outline' },
  { call: (p) => p.decorationColor('primary'), className: 'decoration-primary' },
  { call: (p) => p.accentColor('primary'), className: 'accent-primary' },
  { call: (p) => p.caretColor('primary'), className: 'caret-primary' },
  { call: (p) => p.fillColor('primary'), className: 'fill-primary' },
  { call: (p) => p.strokeColor('outline'), className: 'stroke-outline' },
  { call: (p) => p.strokeColor('white', 20), className: 'stroke-white/20' },
  { call: (p) => p.fillNone, className: 'fill-none' },
  { call: (p) => p.strokeWidth(2), className: 'stroke-2' },
  { call: (p) => p.gradientFrom('primary'), className: 'from-primary' },
  { call: (p) => p.gradientVia('secondary'), className: 'via-secondary' },
  { call: (p) => p.gradientTo('tertiary'), className: 'to-tertiary' },

  // Layout

  { call: (p) => p.display('flex'), className: 'flex' },
  { call: (p) => p.display('hidden'), className: 'hidden' },
  { call: (p) => p.display('table-cell'), className: 'table-cell' },
  { call: (p) => p.displayBlock, className: 'block' },
  { call: (p) => p.displayInlineBlock, className: 'inline-block' },
  { call: (p) => p.displayContents, className: 'contents' },
  { call: (p) => p.hiddenBelow('md'), className: 'max-md:hidden' },
  { call: (p) => p.hiddenFrom('lg'), className: 'lg:hidden' },
  { call: (p) => p.flexDirection('col'), className: 'flex-col' },
  { call: (p) => p.flexDirection('row-reverse'), className: 'flex-row-reverse' },
  { call: (p) => p.flexWrap('wrap'), className: 'flex-wrap' },
  { call: (p) => p.alignItems('center'), className: 'items-center' },
  { call: (p) => p.justifyContent('between'), className: 'justify-between' },
  { call: (p) => p.alignSelf('end'), className: 'self-end' },
  { call: (p) => p.flexFactor(1), className: 'flex-1' },
  // A fraction is a class in brackets alone: `flex-1.5` is no class.
  { call: (p) => p.flexFactor(1.5), className: 'flex-[1.5]' },
  { call: (p) => p.flexFactor('none'), className: 'flex-none' },
  { call: (p) => p.flexFactor('auto'), className: 'flex-auto' },
  { call: (p) => p.flexShrink(0), className: 'shrink-0' },
  { call: (p) => p.flexGrow(), className: 'grow' },
  { call: (p) => p.flexGrow(0), className: 'grow-0' },
  { call: (p) => p.gap(3), className: 'gap-3' },
  { call: (p) => p.gap(3.5), className: 'gap-3.5' },
  { call: (p) => p.gap({ px: 1 }), className: 'gap-[1px]' },
  { call: (p) => p.rowGap(2), className: 'gap-y-2' },
  { call: (p) => p.columnGap(4), className: 'gap-x-4' },
  { call: (p) => p.spaceBetween(4), className: 'space-y-4' },
  { call: (p) => p.spaceBetween(2, 'horizontal'), className: 'space-x-2' },
  { call: (p) => p.spaceBetween(-2, 'horizontal'), className: '-space-x-2' },
  { call: (p) => p.gridColumns(3), className: 'grid-cols-3' },
  { call: (p) => p.gridRows(2), className: 'grid-rows-2' },
  {
    call: (p) => p.gridTemplate([{ fr: 1 }, { px: 320 }]),
    className: 'grid-cols-[1fr_320px]',
  },
  { call: (p) => p.gridTemplate(['auto', { fr: 2 }], 'y'), className: 'grid-rows-[auto_2fr]' },
  { call: (p) => p.gridAutoTracks({ px: 180 }), className: 'auto-rows-[180px]' },
  { call: (p) => p.gridAutoTracks('auto', 'x'), className: 'auto-cols-auto' },
  { call: (p) => p.tableBorders('collapse'), className: 'border-collapse' },
  { call: (p) => p.borderSpacing(0), className: 'border-spacing-0' },
  { call: (p) => p.borderSpacing({ px: 4 }), className: 'border-spacing-[4px]' },
  {
    call: (p) => p.gridTemplate(['max-content', { fr: 1 }]),
    className: 'grid-cols-[max-content_1fr]',
  },
  {
    call: (p) => p.gridTemplate([{ min: 0, max: { fr: 1 } }, { px: 320 }]),
    className: 'grid-cols-[minmax(0,1fr)_320px]',
  },
  {
    call: (p) => p.gridAutoTracks({ min: 0, max: { fr: 1 } }, 'y'),
    className: 'auto-rows-[minmax(0,1fr)]',
  },
  { call: (p) => p.gridAutoTracks('max-content', 'x'), className: 'auto-cols-[max-content]' },
  { call: (p) => p.snapType('both'), className: 'snap-both' },
  { call: (p) => p.snapType('x'), className: 'snap-x' },
  { call: (p) => p.snapAlign('start'), className: 'snap-start' },
  { call: (p) => p.snapStrictness('mandatory'), className: 'snap-mandatory' },
  { call: (p) => p.columnSpan(2), className: 'col-span-2' },
  { call: (p) => p.columnSpan('full'), className: 'col-span-full' },
  { call: (p) => p.rowSpan('full'), className: 'row-span-full' },
  { call: (p) => p.columnStart(2), className: 'col-start-2' },
  { call: (p) => p.columnEnd('auto'), className: 'col-end-auto' },
  { call: (p) => p.order('first'), className: 'order-first' },
  { call: (p) => p.order(2), className: 'order-2' },
  { call: (p) => p.order('none'), className: 'order-none' },
  { call: (p) => p.placeItems('center'), className: 'place-items-center' },
  { call: (p) => p.justifyItems('center'), className: 'justify-items-center' },
  { call: (p) => p.justifySelf('end'), className: 'justify-self-end' },
  { call: (p) => p.boxSizing('border'), className: 'box-border' },
  { call: (p) => p.boxSizing('content'), className: 'box-content' },
  { call: (p) => p.visibility('hidden'), className: 'invisible' },
  { call: (p) => p.visibility('visible'), className: 'visible' },
  { call: (p) => p.visibility('collapse'), className: 'collapse' },
  { call: (p) => p.scrollBehavior('smooth'), className: 'scroll-smooth' },
  { call: (p) => p.scrollBehavior('auto'), className: 'scroll-auto' },
  // Two classes: the one CSS has for every browser, and the one WebKit and Blink keep beside it.
  {
    call: (p) => p.hideScrollbar,
    className: '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
  },

  // Spacing

  { call: (p) => p.sp('p', 3), className: 'p-3' },
  { call: (p) => p.sp('pr', 2), className: 'pr-2' },
  { call: (p) => p.sp('px', 1.5), className: 'px-1.5' },
  { call: (p) => p.sp('m', 0), className: 'm-0' },
  { call: (p) => p.sp('mt', -2), className: '-mt-2' },
  { call: (p) => p.sp('mx', 'auto'), className: 'mx-auto' },
  { call: (p) => p.sp('mb', { px: -1 }), className: 'mb-[-1px]' },
  { call: (p) => p.sp('p', { rem: 1.5 }), className: 'p-[1.5rem]' },
  // The room the system keeps clear at an edge of the window.
  {
    call: (p) => p.sp('pb', { safeArea: 'bottom' }),
    className: 'pb-[env(safe-area-inset-bottom)]',
  },
  { call: (p) => p.sp('mt', { safeArea: 'top' }), className: 'mt-[env(safe-area-inset-top)]' },
  { call: (p) => p.stack(4), className: 'flex flex-col items-stretch gap-4' },
  { call: (p) => p.mxAuto, className: 'mx-auto' },

  // Size

  { call: (p) => p.w(64), className: 'w-64' },
  { call: (p) => p.w(13), className: 'w-13' },
  { call: (p) => p.w('full'), className: 'w-full' },
  { call: (p) => p.w('1/2'), className: 'w-1/2' },
  { call: (p) => p.w('11/12'), className: 'w-11/12' },
  { call: (p) => p.maxW('5/6'), className: 'max-w-5/6' },
  { call: (p) => p.w('auto'), className: 'w-auto' },
  { call: (p) => p.w('max'), className: 'w-max' },
  { call: (p) => p.w('px'), className: 'w-px' },
  { call: (p) => p.w({ px: 320 }), className: 'w-[320px]' },
  { call: (p) => p.w({ percent: 40 }), className: 'w-[40%]' },
  { call: (p) => p.h(4), className: 'h-4' },
  { call: (p) => p.h('screen'), className: 'h-screen' },
  { call: (p) => p.h({ vh: 100 }), className: 'h-[100vh]' },
  { call: (p) => p.minW(0), className: 'min-w-0' },
  { call: (p) => p.minW('min'), className: 'min-w-min' },
  { call: (p) => p.minH(48), className: 'min-h-48' },
  { call: (p) => p.minH('full'), className: 'min-h-full' },
  { call: (p) => p.maxW('md'), className: 'max-w-md' },
  { call: (p) => p.maxW('none'), className: 'max-w-none' },
  { call: (p) => p.maxW({ percent: 100 }), className: 'max-w-[100%]' },
  { call: (p) => p.maxH(96), className: 'max-h-96' },
  { call: (p) => p.flexBasis(64), className: 'basis-64' },
  { call: (p) => p.flexBasis('auto'), className: 'basis-auto' },
  { call: (p) => p.shrink0, className: 'shrink-0' },
  { call: (p) => p.aspectRatio('video'), className: 'aspect-video' },
  { call: (p) => p.aspectRatio([4, 3]), className: 'aspect-[4/3]' },
  { call: (p) => p.aspectRatio(1.5), className: 'aspect-[1.5]' },

  // Position

  { call: (p) => p.position('absolute'), className: 'absolute' },
  { call: (p) => p.position('static'), className: 'static' },
  { call: (p) => p.offset('top', 0), className: 'top-0' },
  { call: (p) => p.offset('start', 4), className: 'start-4' },
  { call: (p) => p.offset('bottom', -2), className: '-bottom-2' },
  { call: (p) => p.offset('right', 'auto'), className: 'right-auto' },
  { call: (p) => p.offset('left', { percent: -10 }), className: 'left-[-10%]' },
  { call: (p) => p.offset('top', '1/6'), className: 'top-1/6' },
  { call: (p) => p.inset(0), className: 'inset-0' },
  { call: (p) => p.inset(-2), className: '-inset-2' },
  { call: (p) => p.inset('auto'), className: 'inset-auto' },
  { call: (p) => p.inset(4, 'x'), className: 'inset-x-4' },
  { call: (p) => p.zIndex(10), className: 'z-10' },
  { call: (p) => p.zIndex(-1), className: '-z-1' },
  { call: (p) => p.inset0, className: 'inset-0' },
  { call: (p) => p.scrollMargin(8, 'top'), className: 'scroll-mt-8' },
  { call: (p) => p.scrollMargin(4), className: 'scroll-m-4' },
  { call: (p) => p.scrollMargin({ px: 56 }, 'y'), className: 'scroll-my-[56px]' },

  // Typography

  { call: (p) => p.textSize('lg'), className: 'text-lg' },
  { call: (p) => p.textSize('7xl'), className: 'text-7xl' },
  { call: (p) => p.textSize({ px: 13 }), className: 'text-[13px]' },
  { call: (p) => p.fontWeight('semibold'), className: 'font-semibold' },
  { call: (p) => p.fontWeight('black'), className: 'font-black' },
  // A number the scale does not name goes in brackets: `font-200` is no class.
  { call: (p) => p.fontWeight(200), className: 'font-[200]' },
  { call: (p) => p.fontFamily('mono'), className: 'font-mono' },
  { call: (p) => p.fontFamily('display'), className: 'font-display' },
  // A family the app declares: one its stylesheet names, and one it loads by name.
  { call: (p) => p.fontFamily('handwriting'), className: 'font-handwriting' },
  { call: (p) => p.fontFamily('Inter'), className: "font-['Inter']" },
  { call: (p) => p.letterSpacing('wide'), className: 'tracking-wide' },
  { call: (p) => p.letterSpacing({ em: 0.2 }), className: 'tracking-[0.2em]' },
  { call: (p) => p.letterSpacing({ em: -0.5 }), className: 'tracking-[-0.5em]' },
  { call: (p) => p.lineHeight('tight'), className: 'leading-tight' },
  { call: (p) => p.lineHeight(6), className: 'leading-6' },
  { call: (p) => p.lineHeight({ ratio: 1.4 }), className: 'leading-[1.4]' },
  { call: (p) => p.lineHeight({ px: 24 }), className: 'leading-[24px]' },
  { call: (p) => p.textAlign('center'), className: 'text-center' },
  { call: (p) => p.textAlign('end'), className: 'text-end' },
  { call: (p) => p.textTransform('uppercase'), className: 'uppercase' },
  { call: (p) => p.textTransform('normal'), className: 'normal-case' },
  { call: (p) => p.textDecoration('underline'), className: 'underline' },
  { call: (p) => p.textDecoration('line-through'), className: 'line-through' },
  { call: (p) => p.textDecoration('none'), className: 'no-underline' },
  { call: (p) => p.underlineOffset(4), className: 'underline-offset-4' },
  { call: (p) => p.decorationThickness(2), className: 'decoration-2' },
  { call: (p) => p.decorationThickness({ px: 3 }), className: 'decoration-[3px]' },
  { call: (p) => p.whiteSpace('nowrap'), className: 'whitespace-nowrap' },
  { call: (p) => p.whiteSpace('pre-wrap'), className: 'whitespace-pre-wrap' },
  { call: (p) => p.wordBreak('words'), className: 'break-words' },
  { call: (p) => p.wordBreak('anywhere'), className: 'wrap-anywhere' },
  { call: (p) => p.lineClamp(2), className: 'line-clamp-2' },
  { call: (p) => p.textTruncate, className: 'truncate' },
  { call: (p) => p.tabularNumbers, className: 'tabular-nums' },
  { call: (p) => p.antialiased, className: 'antialiased' },
  { call: (p) => p.verticalAlign('middle'), className: 'align-middle' },
  { call: (p) => p.verticalAlign({ px: -3 }), className: 'align-[-3px]' },
  { call: (p) => p.notItalic, className: 'not-italic' },
  { call: (p) => p.textWrap('balance'), className: 'text-balance' },
  { call: (p) => p.textWrap('pretty'), className: 'text-pretty' },
  { call: (p) => p.content(''), className: "content-['']" },
  { call: (p) => p.content('none'), className: 'content-none' },

  // Surfaces

  { call: (p) => p.cornerRadius('lg'), className: 'rounded-lg' },
  { call: (p) => p.cornerRadius('default'), className: 'rounded' },
  { call: (p) => p.cornerRadius('none'), className: 'rounded-none' },
  { call: (p) => p.cornerRadius('md', 'top'), className: 'rounded-t-md' },
  { call: (p) => p.cornerRadius('xl', 'top-left'), className: 'rounded-tl-xl' },
  { call: (p) => p.cornerRadius({ rem: 2 }), className: 'rounded-[2rem]' },
  {
    // Each corner on its own, from the top left round; a corner left out is square.
    call: (p) =>
      p.cornerRadii({
        'top-left': { px: 4 },
        'top-right': { px: 16 },
        'bottom-right': { px: 16 },
        'bottom-left': { px: 16 },
      }),
    className: 'rounded-[4px_16px_16px_16px]',
  },
  {
    call: (p) => p.cornerRadii({ 'top-right': { rem: 0.25 } }),
    className: 'rounded-[0_0.25rem_0_0]',
  },
  { call: (p) => p.roundedFull, className: 'rounded-full' },
  { call: (p) => p.borderWidth(), className: 'border' },
  { call: (p) => p.borderWidth(0), className: 'border-0' },
  { call: (p) => p.borderWidth(2, 'bottom'), className: 'border-b-2' },
  { call: (p) => p.borderWidth(undefined, 'top'), className: 'border-t' },
  { call: (p) => p.borderWidth(0, 'y'), className: 'border-y-0' },
  { call: (p) => p.borderWidth({ px: 1.5 }), className: 'border-[1.5px]' },
  { call: (p) => p.borderStyle('dashed'), className: 'border-dashed' },
  { call: (p) => p.divider('y'), className: 'divide-y' },
  { call: (p) => p.divider('y', 2), className: 'divide-y-2' },
  { call: (p) => p.shadow(), className: 'shadow' },
  { call: (p) => p.shadow('lg'), className: 'shadow-lg' },
  { call: (p) => p.shadow('inner'), className: 'shadow-inner' },
  { call: (p) => p.shadow('none'), className: 'shadow-none' },
  { call: (p) => p.shadow({ px: 20 }), className: 'shadow-[20px]' },
  // A shadow described by its parts; the two offsets are always written.
  {
    call: (p) => p.shadow({ x: 0, y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } }),
    className: 'shadow-[0_12px_40px_rgba(15,15,35,0.06)]',
  },
  {
    call: (p) => p.shadow({ y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } }),
    className: 'shadow-[0_12px_40px_rgba(15,15,35,0.06)]',
  },
  {
    call: (p) =>
      p.shadow({ x: 0, y: 4, blur: 20, spread: -2, color: { rgb: [19, 27, 46], alpha: 0.04 } }),
    className: 'shadow-[0_4px_20px_-2px_rgba(19,27,46,0.04)]',
  },
  {
    call: (p) =>
      p.shadow([
        { x: 0, y: 4, blur: 20, spread: -2, color: { rgb: [19, 27, 46], alpha: 0.04 } },
        { x: 0, y: 12, blur: 40, spread: -8, color: { rgb: [19, 27, 46], alpha: 0.08 } },
      ]),
    className: 'shadow-[0_4px_20px_-2px_rgba(19,27,46,0.04),0_12px_40px_-8px_rgba(19,27,46,0.08)]',
  },
  // Inside the edge; from a variable; a colour at a share; with no colour, which is the text's own.
  {
    call: (p) =>
      p.shadow({
        inset: true,
        x: 0,
        y: 0,
        blur: 0,
        spread: 2,
        color: { rgb: [75, 8, 201], alpha: 0.4 },
      }),
    className: 'shadow-[inset_0_0_0_2px_rgba(75,8,201,0.4)]',
  },
  {
    call: (p) => p.shadow({ x: 0, y: 8, blur: 32, color: { var: '--glow' } }),
    className: 'shadow-[0_8px_32px_var(--glow)]',
  },
  {
    call: (p) => p.shadow({ x: 0, y: 8, blur: 32, color: { var: '--color-primary' }, alpha: 8 }),
    className: 'shadow-[0_8px_32px_color-mix(in_srgb,var(--color-primary)_8%,transparent)]',
  },
  {
    call: (p) => p.shadow({ x: 0, y: 20, blur: 40, spread: -15 }),
    className: 'shadow-[0_20px_40px_-15px]',
  },
  { call: (p) => p.dropShadow(), className: 'drop-shadow' },
  { call: (p) => p.dropShadow('md'), className: 'drop-shadow-md' },
  { call: (p) => p.ring(), className: 'ring' },
  { call: (p) => p.ring(2), className: 'ring-2' },
  { call: (p) => p.ring({ px: 3 }), className: 'ring-[3px]' },
  { call: (p) => p.ringInset, className: 'ring-inset' },
  { call: (p) => p.ringOffset(2), className: 'ring-offset-2' },
  { call: (p) => p.outline(), className: 'outline' },
  { call: (p) => p.outline('none'), className: 'outline-none' },
  { call: (p) => p.outline('hidden'), className: 'outline-hidden' },
  { call: (p) => p.outline(2), className: 'outline-2' },
  { call: (p) => p.outlineStyle('dashed'), className: 'outline-dashed' },
  { call: (p) => p.outlineStyle('solid'), className: 'outline-solid' },
  { call: (p) => p.outlineOffset(2), className: 'outline-offset-2' },
  { call: (p) => p.outlineOffset(-1), className: '-outline-offset-1' },
  { call: (p) => p.opacity(50), className: 'opacity-50' },
  { call: (p) => p.opacity(0), className: 'opacity-0' },
  // A fraction of a percent goes in brackets: bare, `opacity-12.5` is no class.
  { call: (p) => p.opacity(12.5 as Whole), className: 'opacity-[12.5%]' },
  { call: (p) => p.mixBlend('multiply'), className: 'mix-blend-multiply' },
  { call: (p) => p.isolate, className: 'isolate' },
  { call: (p) => p.overflow('hidden'), className: 'overflow-hidden' },
  { call: (p) => p.overflow('auto', 'x'), className: 'overflow-x-auto' },

  // Background

  { call: (p) => p.gradientDirection('br'), className: 'bg-gradient-to-br' },
  { call: (p) => p.bgClip('text'), className: 'bg-clip-text' },
  { call: (p) => p.bgSize('cover'), className: 'bg-cover' },
  { call: (p) => p.bgSize('auto'), className: 'bg-auto' },
  {
    call: (p) =>
      p.bgGradient({
        angle: 135,
        stops: [{ color: '#667eea', at: 0 }, { color: { var: '--chart-to' } }],
      }),
    className: 'bg-[linear-gradient(135deg,#667eea_0%,var(--chart-to))]',
  },
  // A line by the side it runs to, and a stop at a share of a whole.
  {
    call: (p) =>
      p.bgGradient({
        to: 'bottom-right',
        stops: [{ color: 'primary' }, { color: 'tile-absent' }],
      }),
    className:
      'bg-[linear-gradient(to_bottom_right,var(--color-primary),var(--color-tile-absent))]',
  },
  {
    call: (p) =>
      p.bgGradient({
        angle: 160,
        stops: [
          { color: 'background', at: 0 },
          { color: 'primary', alpha: 8, at: 100 },
          { color: 'transparent' },
        ],
      }),
    className:
      'bg-[linear-gradient(160deg,var(--color-background)_0%,color-mix(in_oklab,var(--color-primary)_8%,transparent)_100%,transparent)]',
  },
  {
    call: (p) => p.bgImage('https://example.com/a.png'),
    className: "bg-[url('https://example.com/a.png')]",
  },
  // A style the app defines for itself is its name, as the app's stylesheet defines it.
  { call: (p) => p.appStyle('dot-grid'), className: 'dot-grid' },
  { call: (p) => p.bgRepeat('no-repeat'), className: 'bg-no-repeat' },
  { call: (p) => p.bgRepeat('repeat-x'), className: 'bg-repeat-x' },
  { call: (p) => p.bgPosition('top-left'), className: 'bg-top-left' },
  { call: (p) => p.bgAttachment('fixed'), className: 'bg-fixed' },

  // Effects

  { call: (p) => p.blur(), className: 'blur' },
  { call: (p) => p.blur('lg'), className: 'blur-lg' },
  { call: (p) => p.blur('none'), className: 'blur-none' },
  { call: (p) => p.blur({ px: 8 }), className: 'blur-[8px]' },
  { call: (p) => p.backdropBlur('md'), className: 'backdrop-blur-md' },
  { call: (p) => p.brightness(110), className: 'brightness-110' },
  { call: (p) => p.brightness(75), className: 'brightness-75' },
  { call: (p) => p.transition('width'), className: 'transition-[width]' },
  { call: (p) => p.transition('stroke-dashoffset'), className: 'transition-[stroke-dashoffset]' },
  { call: (p) => p.grayscale(), className: 'grayscale' },
  { call: (p) => p.grayscale(30), className: 'grayscale-30' },
  { call: (p) => p.invert, className: 'invert' },

  // Motion

  { call: (p) => p.transition(), className: 'transition' },
  { call: (p) => p.transition('colors'), className: 'transition-colors' },
  { call: (p) => p.transition('opacity'), className: 'transition-opacity' },
  { call: (p) => p.duration(150), className: 'duration-150' },
  { call: (p) => p.ease('in-out'), className: 'ease-in-out' },
  { call: (p) => p.animation('spin'), className: 'animate-spin' },
  { call: (p) => p.animation('none'), className: 'animate-none' },
  // An element entering or leaving: the animation, then a class for each part of the edge.
  { call: (p) => p.enter(), className: 'animate-in' },
  { call: (p) => p.exit(), className: 'animate-out' },
  {
    call: (p) => p.enter({ opacity: 0, scale: 95, side: 'bottom' }),
    className: 'animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-full',
  },
  { call: (p) => p.enter({ side: 'left' }), className: 'animate-in slide-in-from-left-full' },
  {
    call: (p) => p.exit({ opacity: 0, side: 'right' }),
    className: 'animate-out fade-out-0 slide-out-to-right-full',
  },
  { call: (p) => p.exit({ scale: 80 }), className: 'animate-out zoom-out-80' },
  { call: (p) => p.scale(110), className: 'scale-110' },
  { call: (p) => p.scale({ ratio: 0.98 }), className: 'scale-[0.98]' },
  { call: (p) => p.scale({ ratio: -1 }), className: 'scale-[-1]' },
  { call: (p) => p.rotate(45), className: 'rotate-45' },
  { call: (p) => p.rotate(-90), className: '-rotate-90' },
  { call: (p) => p.rotateX(15), className: 'rotate-x-15' },
  { call: (p) => p.rotateY(-20), className: '-rotate-y-20' },
  { call: (p) => p.skewX(6), className: 'skew-x-6' },
  { call: (p) => p.skewY(-2), className: '-skew-y-2' },
  { call: (p) => p.preserve3d, className: 'transform-3d' },
  { call: (p) => p.translateX(4), className: 'translate-x-4' },
  { call: (p) => p.translateX('full'), className: 'translate-x-full' },
  { call: (p) => p.translateY('-full'), className: '-translate-y-full' },
  { call: (p) => p.translateY(-2), className: '-translate-y-2' },
  { call: (p) => p.translateX({ percent: -50 }), className: 'translate-x-[-50%]' },
  { call: (p) => p.transformOrigin('top-left'), className: 'origin-top-left' },

  // Interaction and media

  { call: (p) => p.cursor('pointer'), className: 'cursor-pointer' },
  { call: (p) => p.cursor('not-allowed'), className: 'cursor-not-allowed' },
  { call: (p) => p.cursor('ns-resize'), className: 'cursor-ns-resize' },
  { call: (p) => p.cursor('col-resize'), className: 'cursor-col-resize' },
  { call: (p) => p.cursorPointer, className: 'cursor-pointer' },
  { call: (p) => p.pointerEvents('none'), className: 'pointer-events-none' },
  { call: (p) => p.pointerEventsAuto, className: 'pointer-events-auto' },
  { call: (p) => p.userSelect('none'), className: 'select-none' },
  { call: (p) => p.touchAction('manipulation'), className: 'touch-manipulation' },
  { call: (p) => p.resize('none'), className: 'resize-none' },
  { call: (p) => p.resize('both'), className: 'resize' },
  { call: (p) => p.appearance, className: 'appearance-none' },
  { call: (p) => p.objectFit('contain'), className: 'object-contain' },
  { call: (p) => p.objectCover, className: 'object-cover' },
  { call: (p) => p.objectPosition('top'), className: 'object-top' },
  { call: (p) => p.listStyle('disc'), className: 'list-disc' },
  { call: (p) => p.listStyle('inside'), className: 'list-inside' },
]

/**
 * The most-used classes of the flagship templates, as they are written today. Moving a class
 * into a ClassMap call must give the same class back.
 */
const FLEET = `
text-on-surface-variant uppercase tracking-widest border text-on-surface rounded-full
transition-colors rounded-xl font-bold text-primary font-mono text-sm items-center
tracking-tight text-[10px] relative flex rounded-2xl rounded-lg bg-surface-container-lowest
font-extrabold absolute shadow-sm bg-surface-container-low text-on-primary bg-surface
border-outline-variant text-xs w-full transition-all bg-primary font-black text-white
rounded-md tabular-nums text-error overflow-hidden text-base inline-flex block shrink-0 gap-2
border-outline-variant/40 font-semibold hover:underline min-w-0 grid text-center
hover:text-primary grid-cols-1 leading-relaxed justify-center rounded flex-wrap flex-1
text-[11px] tracking-wider focus:ring-2 bg-surface-container truncate bg-gradient-to-br mx-auto
z-10 border-b px-3 disabled:opacity-50 text-3xl font-medium py-2 text-success flex-col px-4
hover:bg-surface-container outline-none focus:outline-none from-primary disabled:opacity-60
hover:text-on-surface focus:border-primary shadow-md gap-3 font-headline border-outline-variant/30
pointer-events-none gap-4 blur-3xl mt-1 py-3 text-lg backdrop-blur-md border-none
hover:opacity-90 border-t hidden transition-transform text-2xl shadow-lg text-left text-xl
text-foreground-secondary bg-transparent text-on-error-container mb-2 inset-0
transition-opacity gap-1 text-right font-display hover:bg-surface-container-low py-1 gap-6
border-border px-2 text-[18px] space-y-3 h-full bg-primary/10 bg-error-container space-y-4
py-0.5 text-secondary text-4xl bg-background justify-between text-outline bg-primary-container
hover:-translate-y-0.5 top-0 inline-block mb-4 mt-2 hover:shadow-lg tracking-wide
tracking-tighter whitespace-nowrap font-body border-outline-variant/20 md:grid-cols-2
text-warning focus:ring-primary/20 h-10 bg-surface-container-high mb-3 text-primary-dark px-6
leading-tight divide-y text-5xl sm:grid-cols-2 to-primary-container
`
  .split(/\s+/)
  .filter(Boolean)

/** A member called without the types, as plain JavaScript or `any` would. */
const untyped = (member: string) =>
  (classMap as unknown as Record<string, (...args: unknown[]) => unknown>)[member]

/** Every class the table can emit. */
function emittedClasses(): string[] {
  const classes = new Set<string>()
  for (const spec of Object.values(PRIMITIVE_SPECS)) {
    for (const args of sampleCalls(spec)) {
      const className = emitPrimitive(spec, args)
      if (className) classes.add(className)
    }
  }
  return [...classes]
}

/**
 * Reads a class into its call and makes that call on the class map, the way a component that
 * uses the primitives does.
 */
function writeAgain(className: string): string | undefined {
  const parsed = parsePrimitive(className)
  if (!parsed) return undefined
  const view: Record<string, unknown> = Object.keys(parsed.condition).length
    ? classMap.when(parsed.condition)
    : classMap
  const member = view[parsed.method]
  return typeof member === 'function'
    ? (member as (...args: unknown[]) => string)(...parsed.args)
    : (member as string)
}

describe('the class each call writes', () => {
  it('is the class the interface documents, for every member', () => {
    expect(GOLDEN.map((golden) => golden.call(classMap))).toEqual(GOLDEN.map((g) => g.className))
  })

  it('leaves out no member', () => {
    const seen = new Set<string>()
    const record = (view: UIClassMapPrimitives): UIClassMapPrimitives =>
      new Proxy(view, {
        get: (target, key) => {
          seen.add(String(key))
          return Reflect.get(target, key)
        },
      })
    for (const golden of GOLDEN) golden.call(record(classMap))
    expect([...seen].sort()).toEqual(
      [
        ...Object.keys(PRIMITIVE_SPECS),
        'sp',
        'stack',
        'hideScrollbar',
        'hiddenBelow',
        'hiddenFrom',
        'enter',
        'exit',
        'appStyle',
      ].sort(),
    )
  })

  it('writes a member that is one class, with no argument, as that class', () => {
    for (const [method, spec] of Object.entries(PRIMITIVE_SPECS)) {
      const options = spec.args[0]?.kind === 'enum' ? Object.keys(spec.args[0].options) : []
      if (options.length === 1 && options[0] === '') {
        expect(emitPrimitive(spec, []), method).toBe(classMap[method])
      }
    }
  })
})

describe('the spacing members', () => {
  it('give the style object for several values, with the more specific side last', () => {
    expect(classMap.sp({ px: 4, pr: 2 })).toEqual({ paddingLeft: '1rem', paddingRight: '0.5rem' })
    expect(classMap.sp({ p: 3, pt: 5, m: -2, mt: 0 })).toEqual({
      paddingTop: '1.25rem',
      paddingBottom: '0.75rem',
      paddingLeft: '0.75rem',
      paddingRight: '0.75rem',
      marginTop: '0px',
      marginBottom: '-0.5rem',
      marginLeft: '-0.5rem',
      marginRight: '-0.5rem',
    })
  })

  it('keep that object under a condition, which has no class to go in front of', () => {
    expect(classMap.when({ on: 'hover' }).sp({ px: 4 })).toEqual({
      paddingLeft: '1rem',
      paddingRight: '1rem',
    })
  })

  it('give each step of the scale its length: a quarter of it in rem, and none for zero', () => {
    // One step is the theme's base spacing unit, 4 px, which is a quarter of a rem of 16 px.
    for (const step of SPACING_STEP_NAMES)
      expect(classMap.sp({ p: step }), step).toEqual({
        paddingTop: Number(step) === 0 ? '0px' : `${Number(step) / 4}rem`,
        paddingBottom: Number(step) === 0 ? '0px' : `${Number(step) / 4}rem`,
        paddingLeft: Number(step) === 0 ? '0px' : `${Number(step) / 4}rem`,
        paddingRight: Number(step) === 0 ? '0px' : `${Number(step) / 4}rem`,
      })
    expect(classMap.sp({ m: -4.5 })).toEqual({
      marginTop: '-1.125rem',
      marginBottom: '-1.125rem',
      marginLeft: '-1.125rem',
      marginRight: '-1.125rem',
    })
  })

  it('take a margin of a logical side, as the text reads it', () => {
    expect(classMap.sp('me', 1)).toBe('me-1')
    expect(classMap.sp('ms', -2)).toBe('-ms-2')
    expect(classMap.sp({ ms: 2, me: 1 })).toEqual({
      marginInlineStart: '0.5rem',
      marginInlineEnd: '0.25rem',
    })
    // A padding has no logical side: only a margin takes one.
    expect(classMap.sp('p', 4.5)).toBe('p-4.5')
  })
})

describe('reading a class back', () => {
  it('gives the call that writes the class, and its condition', () => {
    expect(parsePrimitive('hover:text-primary')).toEqual({
      method: 'textColor',
      args: ['primary'],
      condition: { on: 'hover' },
    })
    expect(parsePrimitive('md:hover:bg-surface/50')).toEqual({
      method: 'bgColor',
      args: ['surface', 50],
      condition: { on: 'hover', from: 'md' },
    })
    expect(parsePrimitive('border-t-primary/50')).toEqual({
      method: 'borderColor',
      args: ['primary', 'top', 50],
      condition: {},
    })
    expect(parsePrimitive('-mt-2')).toEqual({ method: 'sp', args: ['mt', -2], condition: {} })
    expect(parsePrimitive('mx-auto')).toEqual({ method: 'sp', args: ['mx', 'auto'], condition: {} })
    expect(parsePrimitive('left-[-10%]')).toEqual({
      method: 'offset',
      args: ['left', { percent: -10 }],
      condition: {},
    })
    expect(parsePrimitive('-top-20')).toEqual({
      method: 'offset',
      args: ['top', -20],
      condition: {},
    })
    expect(parsePrimitive('rounded-t-lg')).toEqual({
      method: 'cornerRadius',
      args: ['lg', 'top'],
      condition: {},
    })
    expect(parsePrimitive('text-[13px]')).toEqual({
      method: 'textSize',
      args: [{ px: 13 }],
      condition: {},
    })
    expect(parsePrimitive('leading-[1.4]')).toEqual({
      method: 'lineHeight',
      args: [{ ratio: 1.4 }],
      condition: {},
    })
    expect(parsePrimitive('tracking-[0.2em]')).toEqual({
      method: 'letterSpacing',
      args: [{ em: 0.2 }],
      condition: {},
    })
    expect(parsePrimitive('max-md:hidden')).toEqual({
      method: 'hiddenBelow',
      args: ['md'],
      condition: {},
    })
    expect(parsePrimitive('sm:hidden')).toEqual({
      method: 'hiddenFrom',
      args: ['sm'],
      condition: {},
    })
    expect(parsePrimitive('md:flex')).toEqual({
      method: 'display',
      args: ['flex'],
      condition: { from: 'md' },
    })
    expect(parsePrimitive('dark:bg-surface')).toEqual({
      method: 'bgColor',
      args: ['surface'],
      condition: { dark: true },
    })
    expect(parsePrimitive('first:pt-0')).toEqual({
      method: 'sp',
      args: ['pt', 0],
      condition: { first: true },
    })
    expect(parsePrimitive('placeholder:text-primary')).toEqual({
      method: 'textColor',
      args: ['primary'],
      condition: { part: 'placeholder' },
    })
  })

  it('reads a text colour before a text size, and a size before a colour of the same name', () => {
    expect(parsePrimitive('text-lg')?.method).toBe('textSize')
    expect(parsePrimitive('text-white')?.method).toBe('textColor')
    expect(parsePrimitive('border-x-2')?.method).toBe('borderWidth')
    expect(parsePrimitive('border-x-primary')?.method).toBe('borderColor')
  })

  it('reads a class an older member is as the primitive that now writes it', () => {
    expect(parsePrimitive('tracking-widest')).toEqual({
      method: 'letterSpacing',
      args: ['widest'],
      condition: {},
    })
    expect(parsePrimitive('text-center')).toEqual({
      method: 'textAlign',
      args: ['center'],
      condition: {},
    })
    expect(parsePrimitive('hover:underline')).toEqual({
      method: 'textDecoration',
      args: ['underline'],
      condition: { on: 'hover' },
    })
    expect(parsePrimitive('flex-1')).toEqual({ method: 'flexFactor', args: [1], condition: {} })
    expect(parsePrimitive('uppercase')).toEqual({
      method: 'textTransform',
      args: ['uppercase'],
      condition: {},
    })
  })

  it('reads a member older than the primitives, which is one class of its own', () => {
    expect(parsePrimitive('italic')).toEqual({ method: 'italic', args: [], condition: {} })
    expect(parsePrimitive('sr-only')).toEqual({ method: 'srOnly', args: [], condition: {} })
    expect(parsePrimitive('not-sr-only')).toEqual({ method: 'notSrOnly', args: [], condition: {} })
    expect(parsePrimitive('material-symbols-outlined')).toEqual({
      method: 'iconGlyphFont',
      args: [],
      condition: {},
    })
  })

  it("reads a class the table has under another spelling as that spelling's call", () => {
    expect(parsePrimitive('flex-grow')).toEqual({ method: 'flexGrow', args: [], condition: {} })
    expect(parsePrimitive('flex-shrink-0')).toEqual({
      method: 'flexShrink',
      args: [0],
      condition: {},
    })
  })

  it('reads a colour of the standard palette, one the caller knows the workspace declares, and one read from a CSS variable', () => {
    expect(parsePrimitive('bg-emerald-500')).toEqual({
      method: 'bgColor',
      args: ['emerald-500'],
      condition: {},
    })
    expect(parsePrimitive('bg-accent', new Set(['accent']))).toEqual({
      method: 'bgColor',
      args: ['accent'],
      condition: {},
    })
    // The type hint of a colour in brackets says nothing the class does not.
    for (const token of ['text-[var(--photo-text)]', 'border-[color:var(--color-border)]']) {
      const [method, variable] = token.startsWith('text-')
        ? ['textColor', '--photo-text']
        : ['borderColor', '--color-border']
      expect(parsePrimitive(token), token).toEqual({
        method,
        args: [{ var: variable }],
        condition: {},
      })
    }
  })

  it('gives nothing for a class the interface does not express', () => {
    for (const className of [
      // A colour the app adds is read only when the caller knows of it.
      'bg-accent',
      'bg-not-a-colour',
      'bg-[not-a-colour]',
      // A share that is not a whole percent has no spelling on the scale.
      'bg-[var(--x)]/[0.025]',
      'p-3.7',
      'grid-cols-13',
      'peer-hover:underline',
      'sm:xl:p-2',
      // An effect of the app's own, which it names as a style; a colour mixed towards another colour.
      'prose',
      'hide-scrollbar',
      '[scrollbar-width:none]',
      '[&::-webkit-scrollbar]:hidden',
      'bg-[radial-gradient(circle_at_2px_2px,rgba(255,255,255,0.18)_1px,transparent_0)]',
      'bg-[color-mix(in_srgb,var(--color-primary)_10%,white)]',
      // A shadow's colour by a theme function, and a family the caller does not know the app has.
      'shadow-[0_1px_0_theme(colors.slate.200)]',
      'shadow-[0_12px_40px_hsla(0,0%,0%,0.1)]',
      "font-['Inter']",
      'dot-grid',
    ]) {
      expect(parsePrimitive(className), className).toBeNull()
    }
  })

  it("reads a class under another spelling as the class the table writes, for the caller's build to vouch for", () => {
    expect(parsePrimitive('z-[60]')).toEqual({ method: 'zIndex', args: [60], condition: {} })
    expect(parsePrimitive('z-[-1]')).toEqual({ method: 'zIndex', args: [-1], condition: {} })
    // A whole number of pixels, where the member takes a length, is the class as it is written.
    expect(parsePrimitive('border-l-[3px]')).toEqual({
      method: 'borderWidth',
      args: [{ px: 3 }, 'left'],
      condition: {},
    })
    expect(parsePrimitive('rotate-[-6deg]')).toEqual({
      method: 'rotate',
      args: [-6],
      condition: {},
    })
    expect(parsePrimitive('shrink')).toEqual({ method: 'flexShrink', args: [1], condition: {} })
    // A number in brackets is that share of a whole (`opacity-[0.07]` is `opacity: 0.07`): read as
    // the percent it is, for the caller's build to vouch for. The percent it would spell bare
    // (`opacity-0.07`, which is `opacity: 0.07%`) is not offered.
    expect(primitiveReadings('opacity-[0.07]').map((reading) => reading.args)).toEqual([[7]])
    expect(parsePrimitive('hover:bg-white/[0.05]')).toEqual({
      method: 'bgColor',
      args: ['white', 5],
      condition: { on: 'hover' },
    })
    expect(parsePrimitive('top-full')).toEqual({
      method: 'offset',
      args: ['top', 'full'],
      condition: {},
    })
    // A spelling of a spelling: a minus in front of a bracket is the value negated inside it.
    expect(parsePrimitive('-rotate-[60deg]')).toEqual({
      method: 'rotate',
      args: [-60],
      condition: {},
    })
    expect(parsePrimitive('[overflow-wrap:anywhere]')).toEqual({
      method: 'wordBreak',
      args: ['anywhere'],
      condition: {},
    })
    expect(parsePrimitive('auto-rows-fr')).toEqual({
      method: 'gridAutoTracks',
      args: [{ min: 0, max: { fr: 1 } }],
      condition: {},
    })
    // Every side together is the utility's own `m`.
    expect(parsePrimitive('scroll-m-8')).toEqual({
      method: 'scrollMargin',
      args: [8],
      condition: {},
    })
    expect(parsePrimitive('placeholder-foreground-tertiary')).toEqual({
      method: 'textColor',
      args: ['foreground-tertiary'],
      condition: { part: 'placeholder' },
    })
    expect(parsePrimitive('justify-self-end')).toEqual({
      method: 'justifySelf',
      args: ['end'],
      condition: {},
    })
    expect(parsePrimitive('lg:justify-items-center')).toEqual({
      method: 'justifyItems',
      args: ['center'],
      condition: { from: 'lg' },
    })
    expect(parsePrimitive('lg:invisible')).toEqual({
      method: 'visibility',
      args: ['hidden'],
      condition: { from: 'lg' },
    })
    expect(parsePrimitive('hover:grayscale-0')).toEqual({
      method: 'grayscale',
      args: [0],
      condition: { on: 'hover' },
    })
    expect(parsePrimitive('outline-dashed')).toEqual({
      method: 'outlineStyle',
      args: ['dashed'],
      condition: {},
    })
    // The outline's own `none` is the outline removed, the member that gives its width.
    expect(parsePrimitive('outline-none')).toEqual({
      method: 'outline',
      args: ['none'],
      condition: {},
    })
    expect(parsePrimitive('cursor-ns-resize')).toEqual({
      method: 'cursor',
      args: ['ns-resize'],
      condition: {},
    })
    expect(parsePrimitive('-skew-y-2')).toEqual({ method: 'skewY', args: [-2], condition: {} })
    expect(parsePrimitive('rotate-x-90')).toEqual({ method: 'rotateX', args: [90], condition: {} })
  })

  it('writes the class again from what it read, for every class the table can emit', () => {
    expect(emittedClasses().filter((className) => writeAgain(className) !== className)).toEqual([])
  })

  it('writes the fleet classes again exactly', () => {
    expect(FLEET.filter((className) => writeAgain(className) !== className)).toEqual([])
  })

  it('reads a gradient by the side it runs to and with a stop at a share of a whole, a picture, a colour with its fallback, and the room kept clear at an edge', () => {
    expect(
      parsePrimitive(
        'bg-[linear-gradient(to_bottom_right,var(--color-primary),var(--color-error))]',
      ),
    ).toEqual({
      method: 'bgGradient',
      args: [
        {
          to: 'bottom-right',
          stops: [{ color: 'primary' }, { color: 'error' }],
        },
      ],
      condition: {},
    })
    expect(
      parsePrimitive(
        'bg-[image:linear-gradient(160deg,var(--color-background)_0%,color-mix(in_oklab,var(--color-primary)_8%,transparent)_100%)]',
      ),
    ).toEqual({
      method: 'bgGradient',
      args: [
        {
          angle: 160,
          stops: [
            { color: 'background', at: 0 },
            { color: 'primary', alpha: 8, at: 100 },
          ],
        },
      ],
      condition: {},
    })
    // A colour blended towards another is not a share of a whole: the build writes it its own way.
    expect(
      parsePrimitive(
        'bg-[linear-gradient(45deg,color-mix(in_oklab,var(--color-primary)_18%,white),white)]',
      ),
    ).toBeNull()
    expect(parsePrimitive("bg-[url('https://example.com/a.png')]")).toEqual({
      method: 'bgImage',
      args: ['https://example.com/a.png'],
      condition: {},
    })
    expect(parsePrimitive('text-[var(--color-on-warning,#2a1c00)]')).toEqual({
      method: 'textColor',
      args: [{ var: '--color-on-warning', fallback: '#2a1c00' }],
      condition: {},
    })
    expect(parsePrimitive('bg-[var(--color-panel,var(--color-surface))]')).toEqual({
      method: 'bgColor',
      args: [{ var: '--color-panel', fallback: 'surface' }],
      condition: {},
    })
    // The fallback is a colour the call can give again; one it cannot is left unread.
    expect(parsePrimitive('bg-[var(--panel,oklch(0.5 0.1 200))]')).toBeNull()
    expect(parsePrimitive('pb-[env(safe-area-inset-bottom)]')).toEqual({
      method: 'sp',
      args: ['pb', { safeArea: 'bottom' }],
      condition: {},
    })
    // The room kept clear is one edge's: a property of two sides does not take it.
    expect(parsePrimitive('py-[env(safe-area-inset-bottom)]')).toBeNull()
    expect(parsePrimitive('grid-cols-[minmax(0,1.2fr)_260px]')).toEqual({
      method: 'gridTemplate',
      args: [[{ min: 0, max: { fr: 1.2 } }, { px: 260 }]],
      condition: {},
    })
    expect(parsePrimitive('md:grid-cols-[minmax(0,1fr)_minmax(0,auto)]')).toEqual({
      method: 'gridTemplate',
      args: [
        [
          { min: 0, max: { fr: 1 } },
          { min: 0, max: 'auto' },
        ],
      ],
      condition: { from: 'md' },
    })
  })

  it('reads a shadow described by its parts', () => {
    expect(parsePrimitive('shadow-[0_4px_20px_-2px_rgba(19,27,46,0.04)]')).toEqual({
      method: 'shadow',
      args: [{ x: 0, y: 4, blur: 20, spread: -2, color: { rgb: [19, 27, 46], alpha: 0.04 } }],
      condition: {},
    })
    expect(parsePrimitive('shadow-[inset_0_0_0_2px_rgba(0,0,0,0.1)]')).toEqual({
      method: 'shadow',
      args: [
        { inset: true, x: 0, y: 0, blur: 0, spread: 2, color: { rgb: [0, 0, 0], alpha: 0.1 } },
      ],
      condition: {},
    })
    // Several shadows, split between their colours' own commas.
    expect(
      parsePrimitive(
        'shadow-[0_4px_20px_-2px_rgba(19,27,46,0.04),0_12px_40px_-8px_rgba(19,27,46,0.08)]',
      ),
    ).toEqual({
      method: 'shadow',
      args: [
        [
          { x: 0, y: 4, blur: 20, spread: -2, color: { rgb: [19, 27, 46], alpha: 0.04 } },
          { x: 0, y: 12, blur: 40, spread: -8, color: { rgb: [19, 27, 46], alpha: 0.08 } },
        ],
      ],
      condition: {},
    })
    // The theme's variable for one of its roles names that role; another is read as it is.
    expect(parsePrimitive('shadow-[0_8px_32px_var(--color-primary)]')?.args[0]).toEqual({
      x: 0,
      y: 8,
      blur: 32,
      color: 'primary',
    })
    expect(parsePrimitive('shadow-[0_0_28px_var(--glow)]')?.args[0]).toEqual({
      x: 0,
      y: 0,
      blur: 28,
      color: { var: '--glow' },
    })
    // A colour mixed towards transparent is the colour at that share.
    expect(
      parsePrimitive(
        'shadow-[0_8px_30px_-10px_color-mix(in_srgb,var(--color-primary)_55%,transparent)]',
      )?.args[0],
    ).toEqual({ x: 0, y: 8, blur: 30, spread: -10, color: 'primary', alpha: 55 })
    // With no colour, the shadow takes the element's own text colour.
    expect(parsePrimitive('shadow-[0_20px_40px_-15px]')?.args[0]).toEqual({
      x: 0,
      y: 20,
      blur: 40,
      spread: -15,
    })
  })

  it('reads a colour mixed towards transparent as that colour at that share', () => {
    for (const space of ['srgb', 'oklab']) {
      expect(
        parsePrimitive(`bg-[color-mix(in_${space},var(--color-primary)_10%,transparent)]`),
        space,
      ).toEqual({ method: 'bgColor', args: [{ var: '--color-primary' }, 10], condition: {} })
      expect(
        parsePrimitive(`hover:border-[color-mix(in_${space},var(--anim-primary)_40%,transparent)]`),
        space,
      ).toEqual({
        // The side stands between the colour and its share, left out here.
        method: 'borderColor',
        args: [{ var: '--anim-primary' }, undefined, 40],
        condition: { on: 'hover' },
      })
    }
    // A colour written out.
    expect(parsePrimitive('text-[#1a1a2e]')).toEqual({
      method: 'textColor',
      args: ['#1a1a2e'],
      condition: {},
    })
  })

  it('reads a font family the app declares, a family by its variable, and a style of the app', () => {
    const app = { fonts: new Set(['Inter', 'handwriting']), styles: new Set(['dot-grid']) }
    expect(parsePrimitive("font-['Inter']", undefined, app)).toEqual({
      method: 'fontFamily',
      args: ['Inter'],
      condition: {},
    })
    expect(parsePrimitive('font-handwriting', undefined, app)).toEqual({
      method: 'fontFamily',
      args: ['handwriting'],
      condition: {},
    })
    // Without the app's names, a family of the app is left unread.
    expect(parsePrimitive("font-['Inter']")).toBeNull()
    expect(parsePrimitive("font-['Not Loaded']", undefined, app)).toBeNull()
    // A family by its property and variable is the family's own class.
    expect(parsePrimitive('[font-family:var(--font-headline)]')).toEqual({
      method: 'fontFamily',
      args: ['headline'],
      condition: {},
    })
    expect(parsePrimitive('[font-family:var(--font-handwriting)]', undefined, app)).toEqual({
      method: 'fontFamily',
      args: ['handwriting'],
      condition: {},
    })
    expect(parsePrimitive('dark:dot-grid', undefined, app)).toEqual({
      method: 'appStyle',
      args: ['dot-grid'],
      condition: { dark: true },
    })
    expect(parsePrimitive('dot-grid')).toBeNull()
  })

  it('reads the corners on their own, a weight by its number, and a share of a line', () => {
    expect(parsePrimitive('rounded-[4px_16px_16px_16px]')).toEqual({
      method: 'cornerRadii',
      args: [
        {
          'top-left': { px: 4 },
          'top-right': { px: 16 },
          'bottom-right': { px: 16 },
          'bottom-left': { px: 16 },
        },
      ],
      condition: {},
    })
    expect(parsePrimitive('font-[200]')).toEqual({
      method: 'fontWeight',
      args: [200],
      condition: {},
    })
    expect(parsePrimitive('stroke-white/20')).toEqual({
      method: 'strokeColor',
      args: ['white', 20],
      condition: {},
    })
    expect(parsePrimitive('md:divide-y-2')).toEqual({
      method: 'divider',
      args: ['y', 2],
      condition: { from: 'md' },
    })
  })
})

describe('conditions', () => {
  it('are written in the order the keys are given', () => {
    expect(classMap.when({ on: 'hover', from: 'md' }).textColor('primary')).toBe(
      'hover:md:text-primary',
    )
    expect(classMap.when({ from: 'md', on: 'hover' }).textColor('primary')).toBe(
      'md:hover:text-primary',
    )
    expect(classMap.when({ dark: true, below: 'lg' }).displayBlock).toBe('dark:max-lg:block')
    expect(
      classMap.when({ group: 'hover', on: 'focus-visible', part: 'placeholder' }).opacity(0),
    ).toBe('group-hover:focus-visible:placeholder:opacity-0')
  })

  it('leave out a key that is false or missing', () => {
    expect(classMap.when({ first: false, on: undefined, dark: false }).gap(2)).toBe('gap-2')
  })

  it('cover every state, flag, breakpoint and part', () => {
    const written = Object.entries({
      on: 'hover',
      group: 'open',
      peer: 'checked',
      first: true,
      last: true,
      dark: true,
      from: 'xl',
      rtl: true,
      print: true,
      below: 'sm',
      part: 'selection',
      children: true,
    }).map(([key, value]) => classMap.when({ [key]: value } as StyleCondition).gap(2))
    expect(written).toEqual([
      'hover:gap-2',
      'group-open:gap-2',
      'peer-checked:gap-2',
      'first:gap-2',
      'last:gap-2',
      'dark:gap-2',
      'xl:gap-2',
      'rtl:gap-2',
      'print:gap-2',
      'max-sm:gap-2',
      'selection:gap-2',
      '[&>*]:gap-2',
    ])
    // A part drawn before or after the content, a list item's marker, and two states at once.
    expect(classMap.when({ part: 'after' }).content('')).toBe("after:content-['']")
    expect(classMap.when({ part: 'before', peer: 'checked' }).translateX('full')).toBe(
      'before:peer-checked:translate-x-full',
    )
    expect(classMap.when({ part: 'marker' }).textColor('primary')).toBe('marker:text-primary')
    expect(classMap.when({ on: ['disabled', 'hover'] }).translateY(0)).toBe(
      'disabled:hover:translate-y-0',
    )
    expect(classMap.when({ on: 'hover' }).translateY(0)).toBe('hover:translate-y-0')
  })

  it("name the group, pick out children of one kind, start from a width of the app's own, and write the class as the one that wins", () => {
    expect(classMap.when({ group: 'hover', name: 'reaction' }).textColor('primary')).toBe(
      'group-hover/reaction:text-primary',
    )
    expect(classMap.when({ peer: 'checked', name: 'terms' }).opacity(100)).toBe(
      'peer-checked/terms:opacity-100',
    )
    expect(classMap.when({ children: 'button' }).shrink0).toBe('[&>button]:shrink-0')
    expect(classMap.when({ descendants: 'button' }).minH({ px: 44 })).toBe(
      '[&_button]:min-h-[44px]',
    )
    expect(classMap.when({ from: { px: 480 } }).textSize('6xl')).toBe('min-[480px]:text-6xl')
    expect(classMap.when({ below: { px: 420 } }).displayBlock).toBe('max-[420px]:block')
    // As Tailwind 4 writes it, after the class; and each class of a member that gives several.
    expect(classMap.when({ important: true }).textSize('5xl')).toBe('text-5xl!')
    expect(classMap.when({ on: 'hover', important: true }).bgColor('surface-secondary')).toBe(
      'hover:bg-surface-secondary!',
    )
    expect(classMap.when({ important: true }).hideScrollbar).toBe(
      '[scrollbar-width:none]! [&::-webkit-scrollbar]:hidden!',
    )
    // Each class of an element's edge goes under the condition.
    expect(classMap.when({ on: 'open' }).enter({ opacity: 0, side: 'bottom' })).toBe(
      'open:animate-in open:fade-in-0 open:slide-in-from-bottom-full',
    )
    expect(classMap.when({ important: true }).exit()).toBe('animate-out!')
    expect(classMap.when({ important: true }).appStyle('dot-grid')).toBe('dot-grid!')
    expect(classMap.when({ important: true }).when({ important: true }).gap(2)).toBe('gap-2!')
    // The same classes, read back.
    expect(parsePrimitive('group-hover/reaction:text-primary')).toEqual({
      method: 'textColor',
      args: ['primary'],
      condition: { group: 'hover', name: 'reaction' },
    })
    expect(parsePrimitive('[&_button]:min-h-[44px]')).toEqual({
      method: 'minH',
      args: [{ px: 44 }],
      condition: { descendants: 'button' },
    })
    expect(parsePrimitive('[&>button]:shrink-0')).toEqual({
      method: 'flexShrink',
      args: [0],
      condition: { children: 'button' },
    })
    expect(parsePrimitive('min-[480px]:text-6xl')).toEqual({
      method: 'textSize',
      args: ['6xl'],
      condition: { from: { px: 480 } },
    })
    expect(parsePrimitive('!text-sm')).toEqual({
      method: 'textSize',
      args: ['sm'],
      condition: { important: true },
    })
    expect(parsePrimitive('hover:text-5xl!')).toEqual({
      method: 'textSize',
      args: ['5xl'],
      condition: { on: 'hover', important: true },
    })
    // A width of the app's own is a condition of the display, not the member of the scale's steps.
    expect(parsePrimitive('min-[480px]:hidden')).toEqual({
      method: 'display',
      args: ['hidden'],
      condition: { from: { px: 480 } },
    })
    // A selector that is no condition of this interface.
    expect(parsePrimitive('[&_summary::-webkit-details-marker]:hidden')).toBeNull()
    expect(parsePrimitive('[&>a:first-child]:mr-4')).toBeNull()
  })
})

describe('a whole percentage', () => {
  it('is refused by the compiler where a fraction is written as a literal', () => {
    // A percentage is whole: 50 is half, 0.5 is half of one percent.
    // @ts-expect-error a fraction is no whole number
    classMap.opacity(0.5)
    // @ts-expect-error as it is no brightness
    classMap.brightness(0.9)
    const held = 50 as number
    expect(classMap.opacity(held)).toBe('opacity-50')
    // A fraction held in a variable is written as the share of a percent it names.
    expect(untyped('opacity')(0.5)).toBe('opacity-[0.5%]')
  })
})

describe('when()', () => {
  it('has every primitive, with the condition in front of its class', () => {
    const view = classMap.when({ on: 'hover' })
    for (const method of Object.keys(PRIMITIVE_SPECS)) {
      expect(typeof view[method as keyof UIClassMapPrimitives], method).toBe(
        typeof classMap[method as keyof typeof classMap],
      )
    }
    expect(view.displayBlock).toBe('hover:block')
    expect(view.textColor('primary')).toBe('hover:text-primary')
    expect(view.sp('px', 4)).toBe('hover:px-4')
    expect(view.stack(2)).toBe('hover:flex hover:flex-col hover:items-stretch hover:gap-2')
    expect(view.hiddenBelow('md')).toBe('hover:max-md:hidden')
  })

  it('gives the same view for the same condition', () => {
    expect(classMap.when({ on: 'hover' })).toBe(classMap.when({ on: 'hover' }))
    expect(classMap.when({ on: 'hover' })).not.toBe(classMap.when({ on: 'focus' }))
  })

  it('narrows again, and again, each condition after the ones before it', () => {
    expect(classMap.when({ on: 'hover' }).when({ from: 'md' }).when({ dark: true }).gap(2)).toBe(
      'hover:md:dark:gap-2',
    )
  })
})

describe('an argument a member does not take', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is not written into a class', () => {
    expect(emitPrimitive(PRIMITIVE_SPECS.gap, [3.7])).toBeNull()
    // A colour is a name spelled as the theme's are, or a variable's name after `--`.
    expect(emitPrimitive(PRIMITIVE_SPECS.textColor, ['blue 500'])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.textColor, ['not-a-colour!'])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.textColor, [{ var: 'chart-color' }])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.textColor, [{ css: '--chart-color' }])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.bgColor, [{ var: '--chart-color' }, 101])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.cornerRadius, [12])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.w, [-4])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.scale, [-1])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.bgColor, ['primary', 101])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.borderColor, ['primary', 'middle'])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.dropShadow, ['inner'])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.gridColumns, [0])).toBeNull()
    expect(emitPrimitive(PRIMITIVE_SPECS.gridColumns, [13])).toBeNull()
  })

  it('stops a development build, naming the member, the value and what it takes', () => {
    expect(() => untyped('gap')(3.7)).toThrowError(
      /^cm\.gap\(3\.7\): 3\.7 is not a value it takes\. It takes a step of the spacing scale: 0, 0\.5, 1, /,
    )
    expect(() => untyped('gridColumns')(13)).toThrowError(
      'cm.gridColumns(13): 13 is not a value it takes. It takes a whole number from 1 to 12.',
    )
    expect(() => untyped('textColor')('blue 500')).toThrowError(
      "cm.textColor('blue 500'): 'blue 500' is not a value it takes. It takes a colour such as 'primary', 'on-primary', 'surface', 'emerald-500', one the app declares in AppColors, a hex number such as '#1a1a2e', or a CSS variable as { var: '--name' }.",
    )
    expect(() => untyped('textColor')({ var: 'chart-color' })).toThrowError(
      /^cm\.textColor\(\{ var: 'chart-color' \}\): \{ var: 'chart-color' \} is not a value it takes\. It takes a colour/,
    )
    expect(() => untyped('borderColor')('primary', 'middle')).toThrowError(
      /^cm\.borderColor\('primary', 'middle'\): 'middle' is not a value it takes \(argument 2 of 2\)\. It takes one of: top, right, bottom, left, x, y\.$/,
    )
    expect(() => untyped('cornerRadius')(12)).toThrowError(
      'cm.cornerRadius(12): 12 is not a value it takes. It takes one of: default, none, sm, md, lg, xl, 2xl, 3xl, full; a number with its unit: { px: 12 }, { rem: 1.5 } or { em: 0.5 }.',
    )
    expect(() => untyped('sp')('q', 3)).toThrowError(
      /a padding \('p', 'px', 'py', 'pt', 'pb', 'pl', 'pr'\)/,
    )
    expect(() => untyped('sp')('p', 'auto')).toThrowError("a margin also takes 'auto'")
    expect(() => untyped('sp')('p', 3.7)).toThrowError(
      /^cm\.sp\('p', 3\.7\): 3\.7 is not a value it takes/,
    )
    expect(() => classMap.when({ on: 'mouseover' } as StyleCondition)).toThrowError(
      "cm.when({ on: 'mouseover' }): 'mouseover' is not a value 'on' takes. It takes 'hover', 'focus', 'focus-visible', 'focus-within', 'active', 'disabled', 'enabled', 'open'.",
    )
    expect(() => classMap.when({ colour: 'dark' } as StyleCondition)).toThrowError(
      "cm.when({ colour: 'dark' }): 'colour' is not a condition. A condition has on, group, name, peer, first, last, dark, rtl, print, from, below, part, children, descendants and important.",
    )
    expect(() => classMap.when({ children: 'button p' } as StyleCondition)).toThrowError(
      "cm.when({ children: 'button p' }): 'button p' is not a value 'children' takes. It takes true, or the tag of an element, such as 'button'.",
    )
    expect(() => classMap.when({ descendants: 'a:hover' } as StyleCondition)).toThrowError(
      "cm.when({ descendants: 'a:hover' }): 'a:hover' is not a value 'descendants' takes. It takes true, or the tag of an element, such as 'button'.",
    )
    expect(() => classMap.when({ from: { px: 0 } } as StyleCondition)).toThrowError(
      "cm.when({ from: { px: 0 } }): { px: 0 } is not a value 'from' takes. It takes 'sm', 'md', 'lg', 'xl', or a width of the app's own as { px: 480 }.",
    )
    expect(() => classMap.when({ important: 'yes' } as unknown as StyleCondition)).toThrowError(
      "cm.when({ important: 'yes' }): 'yes' is not a value 'important' takes. It takes true.",
    )
    expect(() => classMap.when({ name: 'reaction' } as StyleCondition)).toThrowError(
      "cm.when({ name: 'reaction' }): a name is written with 'group' or 'peer'. It takes a name beside one of them.",
    )
    // An edge takes a whole percentage, a side it can come from, and no key beside its three.
    expect(() => untyped('enter')({ opacity: 0.5 })).toThrowError(
      "cm.enter({ opacity: 0.5 }): { opacity: 0.5 } is not a value it takes. It takes where the element is as { opacity: 0, scale: 95, side: 'bottom' }.",
    )
    expect(() => untyped('enter')({ side: 'up' })).toThrowError(
      /^cm\.enter\(\{ side: 'up' \}\): \{ side: 'up' \} is not a value it takes\. It takes where the element is as/,
    )
    expect(() => untyped('enter')({ colour: 'primary' })).toThrowError(
      /^cm\.enter\(\{ colour: 'primary' \}\): \{ colour: 'primary' \} is not a value it takes/,
    )
    expect(() => untyped('exit')('fade')).toThrowError(
      /^cm\.exit\('fade'\): 'fade' is not a value it takes\. It takes where the element is as/,
    )
  })

  it('stops a padding that is given the room kept clear at an edge, where it is not one side', () => {
    expect(() => classMap.sp('py', { safeArea: 'bottom' })).toThrowError(
      "cm.sp('py', { safeArea: 'bottom' }): { safeArea: 'bottom' } is not a value it takes (argument 2 of 2). It takes a number with its unit, or the room kept clear at an edge for one side of it (such as 'pb' or 'mt').",
    )
  })

  it('renders nothing outside a development build', () => {
    vi.stubEnv('DEV', false)
    expect(untyped('gap')(3.7)).toBe('')
    expect(untyped('enter')({ opacity: 0.5 })).toBe('')
    expect(untyped('sp')('q', 3)).toBe('q-3')
    expect(classMap.when({ on: 'mouseover' } as StyleCondition).gap(2)).toBe('mouseover:gap-2')
  })
})

describe('the Tailwind build', () => {
  const bond = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const require = createRequire(import.meta.url)
  const tailwind = dirname(require.resolve('tailwindcss/package.json'))
  /** `theme.css` without its safelist: only the classes under test make rules. */
  const theme = readFileSync(join(bond, 'theme.css'), 'utf8').replace(/^@source .*$/gm, '')

  const stylesheet = async (): Promise<(candidates: string[]) => string> => {
    const compiler = await compile(`@import "tailwindcss";\n${theme}\n`, {
      loadStylesheet: async (id: string, base: string) => {
        const path = id.startsWith('.') ? join(base, id) : join(tailwind, 'index.css')
        return { path, base: dirname(path), content: readFileSync(path, 'utf8') }
      },
    })
    return (candidates) => compiler.build(candidates)
  }

  /**
   * Every class the CSS has a rule for, read from the rules' selectors in one pass. A selector
   * starts with the class's escaped name, so the start of a longer name is not a class of its
   * own.
   */
  const classesWithRule = (css: string): Set<string> => {
    const names = new Set<string>()
    for (const match of css.matchAll(/\.((?:[\w-]|\\.)+)/g)) {
      names.add(match[1].replace(/\\(.)/g, '$1'))
    }
    return names
  }

  const hasRule = (className: string, css: string): boolean => classesWithRule(css).has(className)

  const CONDITIONS = [
    '',
    'hover:',
    'focus:',
    'md:',
    'dark:',
    'first:',
    'group-hover:',
    'placeholder:',
    'rtl:',
    'print:',
    'before:',
    'after:',
    'marker:',
    '[&>*]:',
  ]

  // Compiles the full primitive × condition matrix through Tailwind v4 (~4.4 s on CI runners).
  it(
    'knows every class the primitives can emit, under every kind of condition',
    { timeout: 15_000 },
    async () => {
      const classes = [
        ...emittedClasses(),
        'max-sm:hidden',
        'max-md:hidden',
        'max-lg:hidden',
        'max-xl:hidden',
        'sm:hidden',
        'md:hidden',
        'lg:hidden',
        'xl:hidden',
        'space-y-4',
        'space-x-2',
        'p-3',
        '-mt-2',
        'mx-auto',
        // A half step above three and a half, and a margin of a logical side.
        'pl-4.5',
        'p-11.5',
        'me-1',
        '-ms-2',
        'truncate',
        'text-center',
        // No scrollbar drawn, and an element entering or leaving from every side.
        ...classMap.hideScrollbar.split(/\s+/),
        ...['top', 'bottom', 'left', 'right'].flatMap((side) => [
          ...classMap.enter({ opacity: 0, scale: 50, side }).split(/\s+/),
          ...classMap.exit({ opacity: 0, scale: 50, side }).split(/\s+/),
        ]),
      ]
      const candidates = classes.flatMap((className) =>
        CONDITIONS.map((prefix) => prefix + className),
      )
      const build = await stylesheet()
      const withRule = classesWithRule(build(candidates))
      const unknown = candidates.filter((candidate) => !withRule.has(candidate))
      expect(unknown).toEqual([])
    },
  )

  it('is asked about each class it is said to know', async () => {
    const build = await stylesheet()
    for (const className of [
      'bg-primary/50',
      'text-[13px]',
      'md:hover:bg-surface/50',
      'left-[-10%]',
    ]) {
      expect(hasRule(className, build([className])), className).toBe(true)
    }
    expect(hasRule('bg-primary', build(['hover:bg-primary']))).toBe(false)
  })

  it('gives a rule to each class that draws nothing on its own, so no build says it is no class', async () => {
    const build = await stylesheet()
    for (const className of DRAWS_NOTHING)
      expect(hasRule(className, build([className])), className).toBe(true)
  })

  it('is not taken for a rule by the start of a longer name', async () => {
    // A compiler keeps what it has built, so each answer comes from a fresh one.
    expect(hasRule('p-3', await stylesheet().then((build) => build(['p-3.5'])))).toBe(false)
    expect(hasRule('p-3', await stylesheet().then((build) => build(['p-32'])))).toBe(false)
    expect(
      hasRule('bg-primary', await stylesheet().then((build) => build(['bg-primary/50']))),
    ).toBe(false)
  })

  it('has no rule for classes Tailwind does not know', async () => {
    const build = await stylesheet()
    for (const className of [
      'drop-shadow-inner',
      'ring-offset',
      'border-1.5',
      'scale-0.5',
      'brightness-0.5',
      'p-3.7',
      'text-blue-999',
      'grid-cols-0',
      'col-span-auto',
    ]) {
      expect(hasRule(className, build([className])), className).toBe(false)
    }
  })
})
