import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import type { DragEndEvent } from '@molecule/app-drag-drop'
import { type DragMoveControls, useScopedDragDrop } from '@molecule/app-drag-drop/react'
import { useTranslation } from '@molecule/app-react'
import { getClassMap, type KitMouseEvent, type WebStyle } from '@molecule/app-ui'
import { Box, Pressable, RangeField, SelectField, Text } from '@molecule/app-ui-react/elements'

/**
 * Built-in catalog of effect kinds the rack knows how to render. Each
 * entry has its own parameter schema in {@link EFFECT_PARAM_SCHEMAS}.
 */
export type EffectKind =
  | 'eq'
  | 'compressor'
  | 'reverb'
  | 'delay'
  | 'distortion'
  | 'gate'
  | 'limiter'
  | 'chorus'
  | 'flanger'
  | 'phaser'

/** Ordered list of every effect kind the rack supports. */
export const EFFECT_KINDS: readonly EffectKind[] = [
  'eq',
  'compressor',
  'reverb',
  'delay',
  'distortion',
  'gate',
  'limiter',
  'chorus',
  'flanger',
  'phaser',
] as const

/**
 * Parameter schema entry — a single named knob on an effect panel.
 * `min` / `max` define the closed slider interval, `step` is the
 * granularity of the underlying range input, and `default` is the
 * value used when an effect is created without an explicit value for
 * this param.
 */
export interface EffectParamSchema {
  /** Stable parameter id used as the key inside `Effect.params`. */
  id: string
  /** Lowest allowed value. */
  min: number
  /** Highest allowed value. */
  max: number
  /** Slider step granularity. */
  step: number
  /** Default value when the param is missing on an effect. */
  default: number
}

/**
 * Single effect node in the chain. Effects are pure data — the rack
 * renders them as panels but never executes any DSP itself. The
 * caller is expected to wire the emitted patches/reorders back into
 * a real audio engine (Tone.js, Web Audio API, native `AudioContext`).
 */
export interface Effect {
  /** Stable identifier for the effect (used as a React key + handler arg). */
  id: string
  /** Kind of effect — picks the parameter schema + display label. */
  kind: EffectKind
  /** Whether the effect is currently enabled (i.e. NOT bypassed). */
  enabled: boolean
  /** Map of param id → current value. Missing keys fall back to the schema default. */
  params: Record<string, number>
}

/**
 * Patch describing the changed fields for a single effect-change event.
 * Always carries the effect id; the touched field is set and the rest
 * are absent.
 */
export interface EffectChangePatch {
  /** Effect that changed. */
  id: string
  /** New enabled (bypass-off) state — only set when the bypass toggle moved. */
  enabled?: boolean
  /** Param id that moved — paired with `paramValue`. */
  paramId?: string
  /** New param value — paired with `paramId`. */
  paramValue?: number
}

/** Props for `<AudioEffectsRack>`. */
export interface AudioEffectsRackProps {
  /** Effects rendered as panels from left to right (or top to bottom on narrow viewports). */
  effects: Effect[]
  /**
   * Called for every per-effect change with a partial patch describing
   * which field moved. Bypass emits a single patch on click; param
   * sliders emit a stream of patches as the user drags.
   */
  onChange?: (patch: EffectChangePatch) => void
  /**
   * Called when the user reorders effects (drag-to-reorder via pointer
   * events) with the new full ordering. The caller is expected to apply
   * the new order to its source-of-truth state.
   */
  onReorder?: (nextOrder: Effect[]) => void
  /** Called when the user adds a new effect via the add-effect dropdown. */
  onAdd?: (kind: EffectKind) => void
  /** Called when the user removes an effect via the per-panel remove button. */
  onRemove?: (id: string) => void
  /** Extra classes merged onto the root element. */
  className?: string
  /** Optional children rendered inside the rack container. */
  children?: ReactNode
}

/**
 * Default parameter schemas for the built-in effect kinds. Each entry
 * is a small, opinionated set of knobs that maps onto common DSP
 * controls — values are normalized into ranges that are easy to wire
 * to engines like Tone.js without further mapping.
 */
export const EFFECT_PARAM_SCHEMAS: Record<EffectKind, readonly EffectParamSchema[]> = {
  eq: [
    { id: 'low', min: -24, max: 24, step: 0.5, default: 0 },
    { id: 'mid', min: -24, max: 24, step: 0.5, default: 0 },
    { id: 'high', min: -24, max: 24, step: 0.5, default: 0 },
  ],
  compressor: [
    { id: 'threshold', min: -60, max: 0, step: 0.5, default: -24 },
    { id: 'ratio', min: 1, max: 20, step: 0.1, default: 4 },
    { id: 'attack', min: 0, max: 1, step: 0.001, default: 0.003 },
    { id: 'release', min: 0, max: 1, step: 0.001, default: 0.25 },
  ],
  reverb: [
    { id: 'mix', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'decay', min: 0.1, max: 10, step: 0.1, default: 2 },
    { id: 'predelay', min: 0, max: 0.5, step: 0.001, default: 0.01 },
  ],
  delay: [
    { id: 'time', min: 0, max: 2, step: 0.001, default: 0.25 },
    { id: 'feedback', min: 0, max: 0.95, step: 0.01, default: 0.4 },
    { id: 'mix', min: 0, max: 1, step: 0.01, default: 0.3 },
  ],
  distortion: [
    { id: 'drive', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'tone', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'mix', min: 0, max: 1, step: 0.01, default: 1 },
  ],
  gate: [
    { id: 'threshold', min: -80, max: 0, step: 0.5, default: -40 },
    { id: 'attack', min: 0, max: 1, step: 0.001, default: 0.005 },
    { id: 'release', min: 0, max: 1, step: 0.001, default: 0.1 },
  ],
  limiter: [
    { id: 'threshold', min: -24, max: 0, step: 0.5, default: -1 },
    { id: 'release', min: 0, max: 1, step: 0.001, default: 0.05 },
  ],
  chorus: [
    { id: 'rate', min: 0.1, max: 10, step: 0.1, default: 1.5 },
    { id: 'depth', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'mix', min: 0, max: 1, step: 0.01, default: 0.5 },
  ],
  flanger: [
    { id: 'rate', min: 0.1, max: 10, step: 0.1, default: 0.5 },
    { id: 'depth', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'feedback', min: 0, max: 0.95, step: 0.01, default: 0.5 },
  ],
  phaser: [
    { id: 'rate', min: 0.1, max: 10, step: 0.1, default: 0.5 },
    { id: 'depth', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'feedback', min: 0, max: 0.95, step: 0.01, default: 0.4 },
  ],
}

/**
 * Resolve the current value of a param on an effect, falling back to
 * the schema default when the effect's `params` map is missing the
 * key. Out-of-range / non-finite values are clamped into `[min, max]`.
 *
 * @param effect - The effect whose param to read.
 * @param schema - The schema entry describing the param.
 * @returns The clamped current value (or the schema default).
 */
export function resolveParamValue(effect: Effect, schema: EffectParamSchema): number {
  const raw = effect.params[schema.id]
  const next = typeof raw === 'number' && Number.isFinite(raw) ? raw : schema.default
  if (next < schema.min) return schema.min
  if (next > schema.max) return schema.max
  return next
}

/**
 * Reorder a list of effects by moving the entry at `fromIndex` to
 * `toIndex`. Returns a new array; the input is never mutated. Indices
 * outside the array bounds are clamped, so reorder-from-drop logic
 * doesn't have to worry about edge cases.
 *
 * @param effects - The original ordering.
 * @param fromIndex - Index of the effect being moved.
 * @param toIndex - Target index after the move.
 * @returns A new array with the effect moved into position.
 */
export function reorderEffects(effects: Effect[], fromIndex: number, toIndex: number): Effect[] {
  if (effects.length === 0) return effects
  const clampedFrom = Math.max(0, Math.min(effects.length - 1, fromIndex))
  const clampedTo = Math.max(0, Math.min(effects.length - 1, toIndex))
  if (clampedFrom === clampedTo) return effects
  const next = effects.slice()
  const [moved] = next.splice(clampedFrom, 1)
  next.splice(clampedTo, 0, moved)
  return next
}

/**
 * Multi-effect rack — renders one panel per effect in chain order.
 * Each panel exposes a bypass toggle, a per-param slider grid, and a
 * remove button. A header dropdown lets the user add a new effect of
 * any built-in kind. Drag-to-reorder is implemented via native
 * pointer events — pick up a panel by its drag handle, drop it
 * before/after another panel, and `onReorder` fires with the new
 * full ordering.
 *
 * Pure UI: callers wire the emitted change patches + reorder events
 * back into whatever audio engine they want (Tone.js, the Web Audio
 * API, native `AudioContext`, etc.). Styling routes through
 * `getClassMap()` from `@molecule/app-ui` and all user-visible text
 * routes through `t()` via the companion locale bond
 * `@molecule/app-locales-feature-audio-effects-rack`.
 *
 * @param props - Component props.
 * @returns The rack element.
 */
export function AudioEffectsRack(props: AudioEffectsRackProps): JSX.Element {
  const { effects, onChange, onReorder, onAdd, onRemove, className, children } = props

  const cm = getClassMap()
  const { t } = useTranslation()

  const rackLabel = t('audioEffectsRack.aria.rack', {}, { defaultValue: 'Audio effects rack' })
  const addLabel = t('audioEffectsRack.button.add', {}, { defaultValue: 'Add effect' })
  const addPlaceholder = t(
    'audioEffectsRack.button.addPlaceholder',
    {},
    { defaultValue: 'Add effect…' },
  )
  const removeLabel = t('audioEffectsRack.button.remove', {}, { defaultValue: 'Remove effect' })
  const bypassLabel = t('audioEffectsRack.button.bypass', {}, { defaultValue: 'Bypass' })
  const dragHandleLabel = t(
    'audioEffectsRack.aria.dragHandle',
    {},
    { defaultValue: 'Drag to reorder' },
  )
  const emptyLabel = t(
    'audioEffectsRack.empty',
    {},
    { defaultValue: 'No effects in chain — add one to get started.' },
  )
  /**
   * Localized label for an effect kind — one literal key per kind in the
   * closed {@link EffectKind} union, so the i18n gate can verify every key
   * this call can produce exists in the locale bond.
   *
   * @param kind - The effect kind.
   * @returns The localized kind label.
   */
  const kindLabel = (kind: EffectKind): string => {
    switch (kind) {
      case 'eq':
        return t('audioEffectsRack.kind.eq', {}, { defaultValue: 'EQ' })
      case 'compressor':
        return t('audioEffectsRack.kind.compressor', {}, { defaultValue: 'Compressor' })
      case 'reverb':
        return t('audioEffectsRack.kind.reverb', {}, { defaultValue: 'Reverb' })
      case 'delay':
        return t('audioEffectsRack.kind.delay', {}, { defaultValue: 'Delay' })
      case 'distortion':
        return t('audioEffectsRack.kind.distortion', {}, { defaultValue: 'Distortion' })
      case 'gate':
        return t('audioEffectsRack.kind.gate', {}, { defaultValue: 'Gate' })
      case 'limiter':
        return t('audioEffectsRack.kind.limiter', {}, { defaultValue: 'Limiter' })
      case 'chorus':
        return t('audioEffectsRack.kind.chorus', {}, { defaultValue: 'Chorus' })
      case 'flanger':
        return t('audioEffectsRack.kind.flanger', {}, { defaultValue: 'Flanger' })
      case 'phaser':
        return t('audioEffectsRack.kind.phaser', {}, { defaultValue: 'Phaser' })
    }
  }

  /**
   * Localized label for one param of one effect kind — one literal key per
   * known (kind, param) pair from {@link EFFECT_PARAM_SCHEMAS}. A param id
   * outside the built-in schemas falls back to one literal catch-all key
   * (never a runtime-built key).
   *
   * @param kind - The effect kind.
   * @param paramId - The param id.
   * @returns The localized param label.
   */
  const paramLabel = (kind: EffectKind, paramId: string): string => {
    switch (kind) {
      case 'eq':
        switch (paramId) {
          case 'low':
            return t('audioEffectsRack.param.eq.low', {}, { defaultValue: 'Low' })
          case 'mid':
            return t('audioEffectsRack.param.eq.mid', {}, { defaultValue: 'Mid' })
          case 'high':
            return t('audioEffectsRack.param.eq.high', {}, { defaultValue: 'High' })
        }
        break
      case 'compressor':
        switch (paramId) {
          case 'threshold':
            return t(
              'audioEffectsRack.param.compressor.threshold',
              {},
              { defaultValue: 'Threshold' },
            )
          case 'ratio':
            return t('audioEffectsRack.param.compressor.ratio', {}, { defaultValue: 'Ratio' })
          case 'attack':
            return t('audioEffectsRack.param.compressor.attack', {}, { defaultValue: 'Attack' })
          case 'release':
            return t('audioEffectsRack.param.compressor.release', {}, { defaultValue: 'Release' })
        }
        break
      case 'reverb':
        switch (paramId) {
          case 'mix':
            return t('audioEffectsRack.param.reverb.mix', {}, { defaultValue: 'Mix' })
          case 'decay':
            return t('audioEffectsRack.param.reverb.decay', {}, { defaultValue: 'Decay' })
          case 'predelay':
            return t('audioEffectsRack.param.reverb.predelay', {}, { defaultValue: 'Pre-delay' })
        }
        break
      case 'delay':
        switch (paramId) {
          case 'time':
            return t('audioEffectsRack.param.delay.time', {}, { defaultValue: 'Time' })
          case 'feedback':
            return t('audioEffectsRack.param.delay.feedback', {}, { defaultValue: 'Feedback' })
          case 'mix':
            return t('audioEffectsRack.param.delay.mix', {}, { defaultValue: 'Mix' })
        }
        break
      case 'distortion':
        switch (paramId) {
          case 'drive':
            return t('audioEffectsRack.param.distortion.drive', {}, { defaultValue: 'Drive' })
          case 'tone':
            return t('audioEffectsRack.param.distortion.tone', {}, { defaultValue: 'Tone' })
          case 'mix':
            return t('audioEffectsRack.param.distortion.mix', {}, { defaultValue: 'Mix' })
        }
        break
      case 'gate':
        switch (paramId) {
          case 'threshold':
            return t('audioEffectsRack.param.gate.threshold', {}, { defaultValue: 'Threshold' })
          case 'attack':
            return t('audioEffectsRack.param.gate.attack', {}, { defaultValue: 'Attack' })
          case 'release':
            return t('audioEffectsRack.param.gate.release', {}, { defaultValue: 'Release' })
        }
        break
      case 'limiter':
        switch (paramId) {
          case 'threshold':
            return t('audioEffectsRack.param.limiter.threshold', {}, { defaultValue: 'Threshold' })
          case 'release':
            return t('audioEffectsRack.param.limiter.release', {}, { defaultValue: 'Release' })
        }
        break
      case 'chorus':
        switch (paramId) {
          case 'rate':
            return t('audioEffectsRack.param.chorus.rate', {}, { defaultValue: 'Rate' })
          case 'depth':
            return t('audioEffectsRack.param.chorus.depth', {}, { defaultValue: 'Depth' })
          case 'mix':
            return t('audioEffectsRack.param.chorus.mix', {}, { defaultValue: 'Mix' })
        }
        break
      case 'flanger':
        switch (paramId) {
          case 'rate':
            return t('audioEffectsRack.param.flanger.rate', {}, { defaultValue: 'Rate' })
          case 'depth':
            return t('audioEffectsRack.param.flanger.depth', {}, { defaultValue: 'Depth' })
          case 'feedback':
            return t('audioEffectsRack.param.flanger.feedback', {}, { defaultValue: 'Feedback' })
        }
        break
      case 'phaser':
        switch (paramId) {
          case 'rate':
            return t('audioEffectsRack.param.phaser.rate', {}, { defaultValue: 'Rate' })
          case 'depth':
            return t('audioEffectsRack.param.phaser.depth', {}, { defaultValue: 'Depth' })
          case 'feedback':
            return t('audioEffectsRack.param.phaser.feedback', {}, { defaultValue: 'Feedback' })
        }
        break
    }
    return t('audioEffectsRack.param.fallback', {}, { defaultValue: 'Parameter' })
  }

  const { Scope } = useScopedDragDrop()
  const [draggingId, setDraggingId] = useState<string>()
  const [overId, setOverId] = useState<string>()

  /** Moves a panel to another position in the current chain. */
  function move(from: number, to: number): void {
    if (!effects[from] || !effects[to] || from === to) return
    onReorder?.(reorderEffects(effects, from, to))
  }

  /** Clears drag feedback and applies terminal input against the current effects. */
  function endDrag({ id, overId, reason }: DragEndEvent): void {
    setDraggingId(undefined)
    setOverId(undefined)
    // An input cancellation completes a move to the last visited panel, just like release.
    if (reason === 'unmount' || overId === undefined) return
    move(
      effects.findIndex((effect) => effect.id === id),
      effects.findIndex((effect) => effect.id === overId),
    )
  }

  /** Emits a catalog choice while the selector rests at its placeholder. */
  function handleAdd(value: string): void {
    const kind = EFFECT_KINDS.find((entry) => entry === value)
    if (kind) onAdd?.(kind)
  }

  const rootStyle: WebStyle = {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    userSelect: 'none',
  }

  const headerStyle: WebStyle = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  }

  const chainStyle: WebStyle = {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'stretch',
    gap: 8,
  }

  return (
    <Scope
      onDragStart={({ id }) => setDraggingId(id)}
      onDragMove={({ overId }) => setOverId(overId)}
      onDragEnd={endDrag}
    >
      <Box
        as="div"
        role="group"
        aria-label={rackLabel}
        data-mol-id="audio-effects-rack"
        className={cm.cn(className)}
        webStyle={rootStyle}
      >
        <Box as="div" data-mol-id="audio-effects-rack-header" webStyle={headerStyle}>
          <Text
            as="span"
            data-mol-id="audio-effects-rack-title"
            className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
          >
            {rackLabel}
          </Text>
          <Box
            as="label"
            data-mol-id="audio-effects-rack-add"
            webStyle={{ display: 'flex', alignItems: 'center', gap: 4 }}
          >
            <Text as="span" className={cm.cn(cm.textSize('xs'))} webStyle={{ opacity: 0.7 }}>
              {addLabel}
            </Text>
            <SelectField
              as="select"
              aria-label={addLabel}
              data-mol-id="audio-effects-rack-add-select"
              value=""
              onValueChange={handleAdd}
              options={[
                { value: '', disabled: true, label: addPlaceholder, webDefaultSelected: true },
                ...EFFECT_KINDS.map((kind) => ({ value: kind, label: kindLabel(kind) })),
              ]}
              webStyle={{
                fontSize: 12,
                padding: '4px 6px',
                borderRadius: 4,
                border: '1px solid currentColor',
                background: 'transparent',
                color: 'inherit',
              }}
            />
          </Box>
        </Box>

        {effects.length === 0 ? (
          <Box
            as="div"
            data-mol-id="audio-effects-rack-empty"
            className={cm.cn(cm.textSize('xs'))}
            webStyle={{ opacity: 0.6, padding: 8 }}
          >
            {emptyLabel}
          </Box>
        ) : (
          <Box as="div" data-mol-id="audio-effects-rack-chain" webStyle={chainStyle}>
            {effects.map((effect, index) => (
              <EffectPanel
                key={effect.id}
                effect={effect}
                isDragging={draggingId === effect.id}
                isOverTarget={
                  overId === effect.id && draggingId !== undefined && draggingId !== effect.id
                }
                kindLabel={kindLabel(effect.kind)}
                bypassLabel={bypassLabel}
                removeLabel={removeLabel}
                dragHandleLabel={dragHandleLabel}
                paramLabelFor={(paramId) => paramLabel(effect.kind, paramId)}
                onChange={onChange}
                onRemove={onRemove}
                moveBy={(step) => move(index, index + step)}
                moveControls={{
                  id: `audio-effects-rack-move-${effect.id}`,
                  label: t(
                    'ui.dragDrop.moveItem',
                    { item: kindLabel(effect.kind) },
                    { defaultValue: 'Move {{item}}' },
                  ),
                  cancelLabel: t('ui.dragDrop.cancelMove', {}, { defaultValue: 'Cancel move' }),
                  choices: effects.flatMap((target, destination) =>
                    destination === index
                      ? []
                      : [
                          {
                            targetId: target.id,
                            label: t(
                              'ui.dragDrop.moveToPosition',
                              { position: destination + 1 },
                              { defaultValue: 'Move to position {{position}}' },
                            ),
                          },
                        ],
                  ),
                }}
              />
            ))}
          </Box>
        )}
        {children}
      </Box>
    </Scope>
  )
}

interface EffectPanelProps {
  effect: Effect
  isDragging: boolean
  isOverTarget: boolean
  kindLabel: string
  bypassLabel: string
  removeLabel: string
  dragHandleLabel: string
  paramLabelFor: (paramId: string) => string
  onChange?: (patch: EffectChangePatch) => void
  onRemove?: (id: string) => void
  moveBy: (step: number) => void
  moveControls: DragMoveControls
}

/**
 * Single effect panel — drag handle, kind label, bypass toggle,
 * param slider grid, remove button. Internal building block of
 * `<AudioEffectsRack>`.
 *
 * @param props - Panel props.
 * @returns The panel element.
 */
function EffectPanel(props: EffectPanelProps): JSX.Element {
  const {
    effect,
    isDragging,
    isOverTarget,
    kindLabel,
    bypassLabel,
    removeLabel,
    dragHandleLabel,
    paramLabelFor,
    onChange,
    onRemove,
    moveBy,
    moveControls,
  } = props

  const cm = getClassMap()
  const { Source, Target } = useScopedDragDrop()

  const schema = EFFECT_PARAM_SCHEMAS[effect.kind] ?? []

  const panelStyle: WebStyle = {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    minWidth: 180,
    padding: 8,
    boxSizing: 'border-box',
    border: '1px solid currentColor',
    borderRadius: 4,
    opacity: effect.enabled ? 1 : 0.55,
    boxShadow: isOverTarget ? '0 0 0 2px currentColor inset' : undefined,
    transform: isDragging ? 'scale(0.98)' : undefined,
  }

  const headerStyle: WebStyle = {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
  }

  // Panel-header controls go through the design system. The bypass toggle is a
  // labelled action (solid warning when the effect is bypassed, outline when
  // live); the drag handle and the remove `×` are icon-only chrome, so they
  // take the ghost icon button plus the full 44px touch floor.
  const bypassClass = cm.cn(
    effect.enabled
      ? cm.button({ variant: 'outline', size: 'xs' })
      : cm.button({ variant: 'solid', color: 'warning', size: 'xs' }),
    cm.touchTargetCompact,
  )
  const iconButtonClass = cm.cn(cm.button({ variant: 'ghost', size: 'icon' }), cm.touchTarget)

  /**
   * Toggles the bypass state for this effect and emits an `onChange` patch.
   */
  function handleBypass(event: KitMouseEvent): void {
    event.preventDefault()
    onChange?.({ id: effect.id, enabled: !effect.enabled })
  }

  /**
   * Requests removal of this effect via the `onRemove` callback.
   */
  function handleRemove(event: KitMouseEvent): void {
    event.preventDefault()
    onRemove?.(effect.id)
  }

  /**
   * Emits an `onChange` patch for a single parameter slider movement.
   */
  function handleParam(paramId: string, value: number): void {
    onChange?.({ id: effect.id, paramId, paramValue: value })
  }

  return (
    <Target id={effect.id}>
      {(host) => (
        <Box
          as="div"
          {...host}
          role="group"
          aria-label={kindLabel}
          data-mol-id="audio-effects-rack-panel"
          data-effect-id={effect.id}
          data-effect-kind={effect.kind}
          data-enabled={effect.enabled ? 'true' : 'false'}
          data-dragging={isDragging ? 'true' : 'false'}
          data-drop-target={isOverTarget ? 'true' : 'false'}
          className={cm.cn()}
          webStyle={panelStyle}
        >
          <Box as="div" data-mol-id="audio-effects-rack-panel-header" webStyle={headerStyle}>
            <Source source={{ id: effect.id }} preventDefault controls={moveControls}>
              {(handle) => (
                <Pressable
                  as="button"
                  {...handle}
                  type="button"
                  aria-label={dragHandleLabel}
                  data-mol-id="audio-effects-rack-drag-handle"
                  className={iconButtonClass}
                  // `grab` is the one thing the button CVA cannot express — it hardcodes
                  // `cursor-pointer`, and this control is dragged rather than clicked.
                  webStyle={{ cursor: 'grab' }}
                  onKeyDown={(event) => {
                    if (event.altKey || event.ctrlKey || event.metaKey) return
                    const step =
                      event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                        ? -1
                        : event.key === 'ArrowRight' || event.key === 'ArrowDown'
                          ? 1
                          : 0
                    if (!step) return
                    event.preventDefault()
                    moveBy(step)
                  }}
                >
                  {/* unicode "vertical four dots" — a presentational glyph; not user-locale text */}
                  <Text as="span" aria-hidden="true">
                    {'⋮⋮'}
                  </Text>
                </Pressable>
              )}
            </Source>
            <Text
              as="span"
              data-mol-id="audio-effects-rack-panel-title"
              className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}
              webStyle={{
                flex: 1,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {kindLabel}
            </Text>
            <Pressable
              as="button"
              type="button"
              aria-label={bypassLabel}
              aria-pressed={!effect.enabled ? 'true' : 'false'}
              data-mol-id="audio-effects-rack-bypass"
              className={bypassClass}
              onClick={handleBypass}
            >
              {bypassLabel.charAt(0).toUpperCase()}
            </Pressable>
            <Pressable
              as="button"
              type="button"
              aria-label={removeLabel}
              data-mol-id="audio-effects-rack-remove"
              className={iconButtonClass}
              onClick={handleRemove}
            >
              <Text as="span" aria-hidden="true">
                {'×'}
              </Text>
            </Pressable>
          </Box>

          <Box
            as="div"
            data-mol-id="audio-effects-rack-params"
            webStyle={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 4,
            }}
          >
            {schema.map((param) => {
              const value = resolveParamValue(effect, param)
              const ariaLabel = paramLabelFor(param.id)
              return (
                <Box
                  as="label"
                  key={param.id}
                  data-mol-id="audio-effects-rack-param"
                  data-param-id={param.id}
                  webStyle={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                >
                  <Text as="span" className={cm.cn(cm.textSize('xs'))} webStyle={{ opacity: 0.7 }}>
                    {ariaLabel}
                  </Text>
                  <RangeField
                    type="range"
                    min={param.min}
                    max={param.max}
                    step={param.step}
                    value={value}
                    aria-label={ariaLabel}
                    aria-valuemin={param.min}
                    aria-valuemax={param.max}
                    aria-valuenow={value}
                    data-mol-id="audio-effects-rack-param-input"
                    data-param-id={param.id}
                    webStyle={{ width: '100%' }}
                    onValueChange={(next) => {
                      if (!Number.isFinite(next)) return
                      const clamped =
                        next < param.min ? param.min : next > param.max ? param.max : next
                      handleParam(param.id, clamped)
                    }}
                  />
                </Box>
              )
            })}
          </Box>
        </Box>
      )}
    </Target>
  )
}
