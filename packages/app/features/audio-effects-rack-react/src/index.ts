/**
 * Effects-rack feature for music-DAW and similar audio tools.
 *
 * Renders a chain of effect panels — bypass toggle, per-param slider
 * grid, drag-to-reorder via pointer events, add-effect dropdown,
 * per-panel remove button. Pure UI: callers wire the emitted change
 * patches + reorder events back into a real audio engine (Tone.js,
 * the Web Audio API, native `AudioContext`, etc.).
 *
 * Exports `<AudioEffectsRack>`, the `Effect` / `EffectKind` /
 * `EffectChangePatch` shapes consumed by callers, the built-in
 * `EFFECT_KINDS` list and `EFFECT_PARAM_SCHEMAS` registry, and the
 * `resolveParamValue` / `reorderEffects` helpers used internally.
 *
 * @example
 * ```tsx
 * import {
 *   AudioEffectsRack,
 *   type Effect,
 * } from '@molecule/app-feature-audio-effects-rack-react'
 *
 * const effects: Effect[] = [
 *   { id: 'eq-1', kind: 'eq', enabled: true, params: { low: 2, mid: 0, high: -1 } },
 *   { id: 'rev-1', kind: 'reverb', enabled: true, params: { mix: 0.4, decay: 3 } },
 * ]
 *
 * export function Example() {
 *   return (
 *     <AudioEffectsRack
 *       effects={effects}
 *       onChange={(patch) => console.log('patch', patch)}
 *       onReorder={(next) => console.log('reorder', next)}
 *       onAdd={(kind) => console.log('add', kind)}
 *       onRemove={(id) => console.log('remove', id)}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * All user-visible text routes through the companion locale bond
 * `@molecule/app-locales-feature-audio-effects-rack`. Styling
 * routes through `getClassMap()` from `@molecule/app-ui` — no
 * Tailwind utility class names appear in this package.
 *
 * @module
 */

export * from './AudioEffectsRack.js'
