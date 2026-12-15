/**
 * Solid editor-page top toolbar.
 *
 * Solid counterpart of `@molecule/app-editor-toolbar-react`'s `EditorToolbar` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import {
  type Accessor,
  type Component,
  createMemo,
  For,
  type JSX,
  mapArray,
  type ResolvedChildren,
  type ResolvedJSXElement,
  Show,
} from 'solid-js'

import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-solid'

import type {
  EditorToolbarActionsProps,
  EditorToolbarGroupProps,
  EditorToolbarProps,
  EditorToolbarTitleProps,
  ToolbarAction,
} from './types.js'

/** React's sticky inline style, written to the DOM the way React writes it. */
const STICKY_STYLE = { position: 'sticky', top: '0px', 'z-index': 10 } as const

/** React's divider inline style, written to the DOM the way React writes it. */
const DIVIDER_STYLE = {
  width: '1px',
  height: '24px',
  opacity: 0.2,
  background: 'currentColor',
} as const

/**
 * Resolves a reactive node value in per-item scopes so each child keeps its
 * reactive state while emptied lists (`[]` / `null`) reactively evaluate empty.
 *
 * @param returned - Accessor returning the node or list.
 * @returns Accessor for the resolved children.
 */
function resolveReturned(returned: Accessor<unknown>): Accessor<ResolvedChildren> {
  const isList = createMemo(() => Array.isArray(returned()))
  const items = createMemo((): readonly unknown[] => {
    const value = returned()
    return Array.isArray(value) ? value : [value]
  })
  const parts = mapArray(items, resolveValue)
  return createMemo((): ResolvedChildren => {
    const resolved = parts()
    if (!isList()) return resolved[0]?.()
    return resolved.flatMap((part): ResolvedJSXElement[] => {
      const value = part()
      return Array.isArray(value) ? value : [value]
    })
  })
}

/**
 * Resolves a single child value (function accessor, nested array, or static node).
 *
 * @param value - The value to resolve.
 * @returns Accessor for the resolved value.
 */
function resolveValue(value: unknown): Accessor<ResolvedChildren> {
  if (typeof value === 'function' && value.length === 0) {
    return resolveReturned(createMemo(() => (value as () => unknown)()))
  }
  if (Array.isArray(value)) return resolveReturned(() => value)
  return () => value as ResolvedChildren
}

/**
 * Checks whether a resolved Solid node renders any visible content (matching
 * React's `slot(node)` semantics).
 *
 * @param node - The resolved node value.
 * @returns True when it renders something.
 */
function rendersNode(node: unknown): boolean {
  if (node === null || node === undefined || typeof node === 'boolean' || node === '') return false
  if (Array.isArray(node)) return node.some(rendersNode)
  return true
}

/**
 * Horizontal cluster for composing a toolbar's leading/title/badge items.
 *
 * @param props - Component props (see {@link EditorToolbarGroupProps}).
 * @returns The rendered toolbar group.
 */
export const EditorToolbarGroup: Component<EditorToolbarGroupProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Document title heading (`<h1>`) for composing an {@link EditorToolbar}.
 *
 * @param props - Component props (see {@link EditorToolbarTitleProps}).
 * @returns The rendered toolbar heading.
 */
export const EditorToolbarTitle: Component<EditorToolbarTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h1
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h1>
  )
}

/**
 * Actions cluster for composing an {@link EditorToolbar}'s right-side controls.
 *
 * @param props - Component props (see {@link EditorToolbarActionsProps}).
 * @returns The rendered toolbar actions container.
 */
export const EditorToolbarActions: Component<EditorToolbarActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Editor-page top toolbar — title + optional version/status badge + primary
 * actions (Save, Publish, Test) + secondary icon actions.
 *
 * Renders React's exact DOM: the title row (leading, `<h1>`, badge) and the
 * actions row, with the same ClassMap tokens, the 1px divider between
 * non-empty primary and secondary groups, and the sticky inline style by
 * default (`sticky` defaults to true). Action `label`s render verbatim — the
 * component has no `t()` calls of its own.
 *
 * React keys each action button by `p-<id>` / `s-<id>`, so a re-ordered or
 * re-passed array moves/keeps the rendered buttons per key. Solid's `For`
 * keys by reference, so the primary buttons are keyed through stable per-id
 * records — the record for an id is created once and reused, while the button
 * reads the CURRENT action for its id reactively (a changed label updates in
 * place).
 *
 * @param props - Component props (see {@link EditorToolbarProps}).
 * @returns The rendered toolbar.
 */
export const EditorToolbar: Component<EditorToolbarProps> = (props) => {
  const cm = getClassMap()

  const primaryActions = (): ToolbarAction[] => props.primaryActions ?? []
  const secondaryActions = (): ToolbarAction[] => props.secondaryActions ?? []
  const resolvedChildren = resolveReturned(createMemo(() => props.children))
  const hasChildren = createMemo(() => rendersNode(resolvedChildren()))
  const showLegacy = (): boolean =>
    !hasChildren() ||
    'title' in props ||
    'leading' in props ||
    'badge' in props ||
    primaryActions().length > 0 ||
    secondaryActions().length > 0

  /** One stable record per primary action id, created on first sight. */
  interface Row {
    id: string
  }
  const rows = new Map<string, Row>()
  const keyedRows = (): Row[] => {
    const seen = new Set<string>()
    const list = primaryActions().map((action) => {
      seen.add(action.id)
      let row = rows.get(action.id)
      if (!row) {
        row = { id: action.id }
        rows.set(action.id, row)
      }
      return row
    })
    for (const id of [...rows.keys()]) if (!seen.has(id)) rows.delete(id)
    return list
  }
  const actionFor = (id: string): ToolbarAction | undefined =>
    primaryActions().find((action) => action.id === id)

  /**
   * Renders one toolbar action as a Button, wrapped in a plain anchor when it
   * carries an href — React's `renderAction`. The action is read through an
   * accessor so its props stay reactive across updates.
   *
   * @param action - Accessor for the action to render.
   * @returns The action's element.
   */
  const renderAction = (action: () => ToolbarAction): JSX.Element => {
    const button = (
      <Button
        variant={action().variant ?? 'ghost'}
        color={action().color}
        onClick={action().onClick}
        disabled={action().disabled}
      >
        {action().icon}
        {action().label ? <span>{action().label}</span> : undefined}
      </Button>
    )
    return action().href ? <a href={action().href}>{button}</a> : button
  }

  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
        cm.sp('px', 4),
        cm.sp('py', 2),
        props.className,
      )}
      style={(props.sticky ?? true) ? STICKY_STYLE : undefined}
    >
      <Show when={showLegacy()}>
        <div class={cm.flex({ align: 'center', gap: 'sm' })}>
          {props.leading}
          <h1 class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>{props.title}</h1>
          {props.badge}
        </div>
        <div class={cm.flex({ align: 'center', gap: 'sm' })}>
          <For each={keyedRows()}>
            {(row) => renderAction(() => actionFor(row.id) as ToolbarAction)}
          </For>
          <Show when={secondaryActions().length > 0 && primaryActions().length > 0}>
            <span aria-hidden="true" style={DIVIDER_STYLE} />
          </Show>
          <For each={secondaryActions()}>{(action) => renderAction(() => action)}</For>
        </div>
      </Show>
      {resolvedChildren()}
    </div>
  )
}
