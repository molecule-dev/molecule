/**
 * The molecule spinner mark — the platform's animated loading glyph, as one
 * framework-agnostic SVG string.
 *
 * This module is the SINGLE source of truth for the mark's geometry, motion
 * and paint. Every surface that spins it — the IDE app's `MoleculeSpinner`,
 * the AI streaming indicator (`@molecule/app-ide-react`), and the "Built with
 * Molecule.dev" attribution badge injected into deployed apps — renders
 * {@link moleculeSpinnerMarkSvg} output rather than keeping a copy. Before
 * this existed, four hand-maintained copies drifted into three different
 * looks; if you are tempted to inline this SVG somewhere, import this instead.
 *
 * @remarks
 * **What it renders** — a complete `<svg>…</svg>` element string driven by
 * SMIL (no JS runtime, no CSS keyframes), safe to inject with
 * `innerHTML`/`insertAdjacentHTML` in any framework or none:
 * - a 3-phase atom-swap cycle (one outer atom exchanges with the hub per
 *   phase; the connecting bond fades for the swap);
 * - a slow hub-centered whole-figure rotation;
 * - paint: a seamless one-way blue gradient flow on the bonds plus a warm
 *   glint on each atom — an opaque light→blue base stroke with a peach
 *   head overlay whose ELEMENT opacity ignites exactly while that atom is
 *   in flight (keyed to the same keyTimes/easing as the motion) — or a
 *   plain `currentColor` outline via `paint: 'mono'`.
 *
 * **Gotchas a weak executor gets wrong:**
 * - `gradientId` must be unique per rendered instance on a page — two svgs
 *   sharing one id cross-reference each other's gradients. React wrappers
 *   should pass something derived from `useId()` (strip `:` first).
 * - Default colors are CSS-var-with-fallback strings
 *   (`var(--mol-spin-blue, #4f86f0)`), which theme via `--mol-spin-*` where
 *   they exist (e.g. the molecule.dev landing page) and fall back to the
 *   literal palette elsewhere. Injected into third-party pages (the
 *   attribution badge) they must be overridden with literal hexes — the vars
 *   do not exist there.
 * - The glyph matrix x-translate (`-.78879`) deliberately differs from the
 *   static favicon's (`.81594`): it puts the molecule's hub exactly on the
 *   rotation center (16,16) so the spin never wobbles. Do not "fix" it.
 * - `ariaLabel` produces `role="status"`; omit it for decorative uses, which
 *   get `aria-hidden="true"` instead. Never emit both.
 *
 * @example
 * ```ts
 * import { moleculeSpinnerMarkSvg } from '@molecule/app-ui'
 *
 * // themed, unique per instance
 * const svg = moleculeSpinnerMarkSvg({ size: 24, gradientId: 'spin-1', ariaLabel: 'Loading' })
 *
 * // monochrome, inherits the surrounding text color
 * const mono = moleculeSpinnerMarkSvg({ size: 16, paint: 'mono' })
 *
 * // third-party page (no --mol-spin-* vars): literal colors, CSS-sized
 * const badge = moleculeSpinnerMarkSvg({
 *   gradientId: 'mol-badge-grad',
 *   className: 'mol-badge-mark',
 *   colors: { blue: '#4f86f0', light: '#6e9bf5', peach: '#e0975a' },
 * })
 * ```
 *
 * @module
 */

/** The mark's timings, in CSS duration strings. Swap cycle → glint cycle. */
export interface MoleculeSpinnerTimings {
  /** One full 3-phase atom-swap cycle (also drives bond fades + glints). */
  dur: string
  /** Whole-figure rotation. Keep at two swap cycles for the intended feel. */
  spin: string
  /** Bond gradient flow period (one full translate across the figure). */
  flow: string
}

/** Gradient-mode colors. Any CSS color string, including `var()` forms. */
export interface MoleculeSpinnerColors {
  /** Bond base / glint tail color. */
  blue?: string
  /** Flow highlight / glint head color at rest. */
  light?: string
  /** Glint ignition color while an atom is in flight. */
  peach?: string
}

/** Options for {@link moleculeSpinnerMarkSvg}. */
export interface MoleculeSpinnerMarkOptions {
  /** Motion timings; defaults to the shipped design (2.5s / 5s / 3s). */
  timings?: Partial<MoleculeSpinnerTimings>
  /** `gradient` (default) or `mono` — plain `currentColor` outline, no defs. */
  paint?: 'gradient' | 'mono'
  /** Gradient-mode colors; default the `var(--mol-spin-*, fallback)` set. */
  colors?: MoleculeSpinnerColors
  /**
   * Gradient id for url() references. Must be unique per rendered instance
   * on a page. Defaults to `mol-spinner-gradient`.
   */
  gradientId?: string
  /** Pixel size baked into width/height; omit when CSS sizes the svg. */
  size?: number
  /** Class attribute for the svg element. */
  className?: string
  /** Inline style attribute (already serialized, e.g. `color:re$d`). */
  style?: string
  /** Announce as `role="status"` with this label; omit for `aria-hidden`. */
  ariaLabel?: string
}

const DEFAULT_TIMINGS: MoleculeSpinnerTimings = {
  dur: '2.5s',
  spin: '5s',
  flow: '3s',
}

const DEFAULT_COLORS: Required<MoleculeSpinnerColors> = {
  blue: 'var(--mol-spin-blue, #4f86f0)',
  light: 'var(--mol-spin-blue-light, #6e9bf5)',
  peach: 'var(--mol-spin-peach, #e0975a)',
}

const CSS_EASE = 'cubic-bezier(0.42,0,0.58,1)'

/** Format a decimal keyTime (0..1) as a compact CSS percentage (e.g. `0.033` -> `3.3%`). */
function pct(t: number): string {
  const rounded = Math.round(t * 1000) / 10
  return `${rounded}%`
}

/** Bond fade keyframes, one per phase, phase-locked to the swap they serve. */
const BONDS = [
  {
    // Center-Left: fades during Phase 1
    x1: 16.494,
    x2: 8.563,
    y1: 16,
    y2: 16,
    stops: [
      { t: 0, o: 1, ease: true },
      { t: 0.033, o: 0, ease: false },
      { t: 0.167, o: 0, ease: true },
      { t: 0.217, o: 1, ease: false },
      { t: 1, o: 1, ease: false },
    ],
  },
  {
    // Center-Bottom-right: fades during Phase 2
    x1: 20.959,
    x2: 24.924,
    y1: 18.579,
    y2: 25.446,
    stops: [
      { t: 0, o: 1, ease: false },
      { t: 0.333, o: 1, ease: true },
      { t: 0.367, o: 0, ease: false },
      { t: 0.5, o: 0, ease: true },
      { t: 0.55, o: 1, ease: false },
      { t: 1, o: 1, ease: false },
    ],
  },
  {
    // Center-Top-right: fades during Phase 3
    x1: 20.959,
    x2: 24.924,
    y1: 13.422,
    y2: 6.555,
    stops: [
      { t: 0, o: 1, ease: false },
      { t: 0.667, o: 1, ease: true },
      { t: 0.7, o: 0, ease: false },
      { t: 0.833, o: 0, ease: true },
      { t: 0.883, o: 1, ease: false },
      { t: 1, o: 1, ease: false },
    ],
  },
] as const

/**
 * Atom swap trajectories expressed as CSS `transform: translate(dx, dy)`
 * offsets relative to each atom's resting `(cx, cy)`, plus the swap-synced
 * peach glint opacity pulse. Using CSS `transform` and `opacity` instead of
 * SMIL `cx`/`cy` lets the browser composite the spinner on the GPU without
 * re-tessellating SVG paths on the main thread every frame.
 */
const ATOMS = [
  {
    // Center -> Left (Phase 1), holds
    cx: 19.47,
    cy: 16,
    move: [
      { t: 0, dx: 0, dy: 0, ease: false },
      { t: 0.033, dx: 0, dy: 0, ease: true },
      { t: 0.167, dx: -13.883, dy: 0, ease: false },
      { t: 1, dx: -13.883, dy: 0, ease: false },
    ],
    glint: [
      { t: 0, o: 0, ease: false },
      { t: 0.033, o: 0, ease: true },
      { t: 0.1, o: 1, ease: true },
      { t: 0.167, o: 0, ease: false },
      { t: 1, o: 0, ease: false },
    ],
  },
  {
    // Left -> Center (Phase 1), Center -> BR (Phase 2), holds
    cx: 5.587,
    cy: 16,
    move: [
      { t: 0, dx: 0, dy: 0, ease: false },
      { t: 0.033, dx: 0, dy: 0, ease: true },
      { t: 0.167, dx: 13.883, dy: 0, ease: false },
      { t: 0.367, dx: 13.883, dy: 0, ease: true },
      { t: 0.5, dx: 20.825, dy: 12.023, ease: false },
      { t: 1, dx: 20.825, dy: 12.023, ease: false },
    ],
    glint: [
      { t: 0, o: 0, ease: false },
      { t: 0.033, o: 0, ease: true },
      { t: 0.1, o: 1, ease: true },
      { t: 0.167, o: 0, ease: false },
      { t: 0.367, o: 0, ease: true },
      { t: 0.434, o: 1, ease: true },
      { t: 0.5, o: 0, ease: false },
      { t: 1, o: 0, ease: false },
    ],
  },
  {
    // BR -> Center (Phase 2), Center -> TR (Phase 3), holds
    cx: 26.412,
    cy: 28.023,
    move: [
      { t: 0, dx: 0, dy: 0, ease: false },
      { t: 0.367, dx: 0, dy: 0, ease: true },
      { t: 0.5, dx: -6.942, dy: -12.023, ease: false },
      { t: 0.7, dx: -6.942, dy: -12.023, ease: true },
      { t: 0.833, dx: 0, dy: -24.046, ease: false },
      { t: 1, dx: 0, dy: -24.046, ease: false },
    ],
    glint: [
      { t: 0, o: 0, ease: false },
      { t: 0.367, o: 0, ease: true },
      { t: 0.434, o: 1, ease: true },
      { t: 0.5, o: 0, ease: false },
      { t: 0.7, o: 0, ease: true },
      { t: 0.767, o: 1, ease: true },
      { t: 0.833, o: 0, ease: false },
      { t: 1, o: 0, ease: false },
    ],
  },
  {
    // TR -> Center (Phase 3), holds
    cx: 26.412,
    cy: 3.977,
    move: [
      { t: 0, dx: 0, dy: 0, ease: false },
      { t: 0.7, dx: 0, dy: 0, ease: true },
      { t: 0.833, dx: -6.942, dy: 12.023, ease: false },
      { t: 1, dx: -6.942, dy: 12.023, ease: false },
    ],
    glint: [
      { t: 0, o: 0, ease: false },
      { t: 0.7, o: 0, ease: true },
      { t: 0.767, o: 1, ease: true },
      { t: 0.833, o: 0, ease: false },
      { t: 1, o: 0, ease: false },
    ],
  },
] as const

/** Builds a CSS `@keyframes` body for opacity stops (zero single quotes). */
function opacityKeyframes(
  name: string,
  stops: ReadonlyArray<{ t: number; o: number; ease: boolean }>,
): string {
  const frames = stops
    .map(
      (s) => `${pct(s.t)}{opacity:${s.o}${s.ease ? `;animation-timing-function:${CSS_EASE}` : ''}}`,
    )
    .join('')
  return `@keyframes ${name}{${frames}}`
}

/** Builds a CSS `@keyframes` body for SVG user-unit translate stops (zero single quotes). */
function translateKeyframes(
  name: string,
  stops: ReadonlyArray<{ t: number; dx: number; dy: number; ease: boolean }>,
): string {
  const frames = stops
    .map(
      (s) =>
        `${pct(s.t)}{transform:translate(${s.dx}px,${s.dy}px)${s.ease ? `;animation-timing-function:${CSS_EASE}` : ''}}`,
    )
    .join('')
  return `@keyframes ${name}{${frames}}`
}

/**
 * Minimal attribute-value escaping for {@link MoleculeSpinnerMarkOptions.ariaLabel},
 * the one option that can carry free text. Developer-supplied options
 * (`className`, `style`, `gradientId`, colors) are interpolated verbatim.
 */
function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * The molecule spinner mark as a complete SVG element string (CSS-composited
 * `transform` + `opacity`, framework-agnostic, zero SMIL repaints). See the
 * module docblock for usage and gotchas.
 *
 * @param options - Paint, timings, size, gradient id and a11y shape.
 * @returns A `<svg>…</svg>` markup string.
 */
export function moleculeSpinnerMarkSvg(options: MoleculeSpinnerMarkOptions = {}): string {
  const timings = { ...DEFAULT_TIMINGS, ...options.timings }
  const colors = { ...DEFAULT_COLORS, ...options.colors }
  const gradientId = options.gradientId ?? 'mol-spinner-gradient'
  const prefix = gradientId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const gradient = (options.paint ?? 'gradient') === 'gradient'

  const sizeAttrs =
    options.size !== undefined ? ` width="${options.size}" height="${options.size}"` : ''
  const classAttrs = options.className ? ` class="${options.className}"` : ''
  const styleAttr = options.style ? ` style="${options.style}"` : ''
  const a11yAttrs = options.ariaLabel
    ? ` role="status" aria-label="${escapeAttr(options.ariaLabel)}"`
    : ' aria-hidden="true"'

  const defs = gradient
    ? '<defs>' +
      `<linearGradient id="${gradientId}" gradientUnits="userSpaceOnUse" x1="0" y1="16" x2="32" y2="16" spreadMethod="repeat">` +
      `<stop offset="0" stop-color="${colors.blue}"/>` +
      `<stop offset="0.5" stop-color="${colors.light}"/>` +
      `<stop offset="1" stop-color="${colors.blue}"/>` +
      '</linearGradient>' +
      // Half-period shifted bond gradient cross-faded via compositor opacity
      // instead of SMIL gradientTransform (which repaints every frame on CPU).
      `<linearGradient id="${gradientId}-f" gradientUnits="userSpaceOnUse" x1="0" y1="16" x2="32" y2="16" spreadMethod="repeat">` +
      `<stop offset="0" stop-color="${colors.light}"/>` +
      `<stop offset="0.5" stop-color="${colors.blue}"/>` +
      `<stop offset="1" stop-color="${colors.light}"/>` +
      '</linearGradient>' +
      ATOMS.map(
        (_atom, i) =>
          // Two gradients per atom, composited as two stacked circles: an
          // always-opaque light->blue BASE, and a peach HEAD->transparent-tail
          // OVERLAY whose element opacity ignites with the swap.
          `<linearGradient id="${gradientId}-a${i}" x1="0" y1="0" x2="1" y2="1">` +
          `<stop offset="0" stop-color="${colors.light}"/>` +
          `<stop offset="1" stop-color="${colors.blue}"/>` +
          '</linearGradient>' +
          `<linearGradient id="${gradientId}-g${i}" x1="0" y1="0" x2="1" y2="1">` +
          `<stop offset="0" stop-color="${colors.peach}"/>` +
          `<stop offset="0.55" stop-color="${colors.peach}" stop-opacity="0"/>` +
          '</linearGradient>',
      ).join('') +
      '</defs>'
    : ''

  const cssRules = [
    `.${prefix}-spin{transform-origin:16px 16px;will-change:transform;animation:${prefix}-spin ${timings.spin} linear infinite}`,
    `@keyframes ${prefix}-spin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}`,
    ...(gradient
      ? [
          `.${prefix}-flow{animation:${prefix}-flow ${timings.flow} ease-in-out infinite}`,
          `@keyframes ${prefix}-flow{0%,100%{opacity:0}50%{opacity:1}}`,
        ]
      : []),
    ...BONDS.map(
      (bond, i) =>
        `.${prefix}-b${i}{animation:${prefix}-b${i} ${timings.dur} linear infinite}` +
        opacityKeyframes(`${prefix}-b${i}`, bond.stops),
    ),
    ...ATOMS.map(
      (atom, i) =>
        `.${prefix}-m${i}{animation:${prefix}-m${i} ${timings.dur} linear infinite}` +
        translateKeyframes(`${prefix}-m${i}`, atom.move) +
        (gradient
          ? `.${prefix}-g${i}{animation:${prefix}-g${i} ${timings.dur} linear infinite}` +
            opacityKeyframes(`${prefix}-g${i}`, atom.glint)
          : ''),
    ),
    `@keyframes ${prefix}-pulse{0%,100%{opacity:1}50%{opacity:.45}}`,
    `@media (prefers-reduced-motion:reduce){.${prefix}-spin *{animation:none !important}.${prefix}-spin{animation:${prefix}-pulse 2.4s ease-in-out infinite !important}}`,
  ].join('')

  const groupStroke = gradient ? `url(#${gradientId})` : 'currentColor'

  const bondLines = BONDS.map(
    (bond, i) =>
      `<line class="${prefix}-b${i}" x1="${bond.x1}" x2="${bond.x2}" y1="${bond.y1}" y2="${bond.y2}"/>`,
  ).join('')

  const bonds = gradient
    ? bondLines + `<g class="${prefix}-flow" stroke="url(#${gradientId}-f)">${bondLines}</g>`
    : bondLines

  const atoms = ATOMS.map((atom, i) => {
    if (!gradient) {
      return `<g class="${prefix}-m${i}"><circle cx="${atom.cx}" cy="${atom.cy}" r="2.976"/></g>`
    }
    return (
      `<g class="${prefix}-m${i}">` +
      `<circle cx="${atom.cx}" cy="${atom.cy}" r="2.976" stroke="url(#${gradientId}-a${i})"/>` +
      `<circle class="${prefix}-g${i}" cx="${atom.cx}" cy="${atom.cy}" r="2.976" stroke="url(#${gradientId}-g${i})"/>` +
      '</g>'
    )
  }).join('')

  return (
    `<svg xmlns="http://www.w3.org/2000/svg"${sizeAttrs}${classAttrs}${styleAttr}` +
    ` viewBox="0 0 32 32"${a11yAttrs} focusable="false">` +
    `<style>${cssRules}</style>` +
    defs +
    `<g class="${prefix}-spin">` +
    `<g transform="matrix(.86229 0 0 .86229 -.78879 2.2034)" stroke="${groupStroke}" stroke-linecap="round" stroke-linejoin="round" stroke-miterlimit="10" stroke-width="2.4737" fill="none">` +
    bonds +
    atoms +
    '</g></g></svg>'
  )
}
