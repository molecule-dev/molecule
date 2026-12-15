import { type JSX, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { type CanvasViewport, createCanvasInteraction } from '@molecule/app-canvas-logic'
import {
  CanvasEdge,
  CanvasNode,
  CanvasSurface,
  type Point,
} from '@molecule/app-feature-canvas-react'
import { useTranslation } from '@molecule/app-react'
import {
  type ElementHandle,
  getClassMap,
  type TextFieldKeyEvent,
  type WebStyle,
} from '@molecule/app-ui'
import { Box, Pressable, Text, TextField } from '@molecule/app-ui-react/elements'

import {
  computeHorizontalTreePositions,
  computeRadialPositions,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
} from './layout.js'
import { addChild, setNodeText, toggleCollapsed } from './tree.js'
import type { MindMapLayout, MindMapNode } from './types.js'

/** `<MindMapCanvas>` props. */
export interface MindMapCanvasProps {
  /**
   * Root of the mind-map tree. The canvas is fully-controlled when
   * `onChange` is supplied; otherwise the component manages its own
   * mirror via `useState`.
   */
  root: MindMapNode
  /**
   * Optional change callback. When provided, the canvas runs in
   * controlled mode — every fold/edit/add-child mutation calls
   * `onChange(nextRoot)` and the parent decides whether to commit.
   */
  onChange?: (next: MindMapNode) => void
  /** Layout strategy. Defaults to `'radial'`. */
  layout?: MindMapLayout
  /** Initial pan and zoom of the mind-map camera. */
  initialViewport?: CanvasViewport
  /** Width of the surface in CSS pixels. Defaults to `800`. */
  width?: number
  /** Height of the surface in CSS pixels. Defaults to `600`. */
  height?: number
  /** Node width in canvas units. Defaults to {@link DEFAULT_NODE_WIDTH}. */
  nodeWidth?: number
  /** Node height in canvas units. Defaults to {@link DEFAULT_NODE_HEIGHT}. */
  nodeHeight?: number
  /** Fired when a node is clicked (single click, no drag). */
  onNodeClick?: (node: MindMapNode) => void
  /**
   * Fired when a node's text is committed via inline edit. Receives the
   * node id and the new text. Useful for analytics / autosave.
   */
  onNodeEdit?: (id: string, text: string) => void
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional overlay or toolbar content rendered inside the outer wrapper after the canvas surface. */
  children?: ReactNode
}

/**
 * Mind-map canvas — a thin domain wrapper over
 * `@molecule/app-feature-canvas-react`. Composes `<CanvasSurface>` for
 * pan/zoom, `<CanvasNode>` for each tree node, and `<CanvasEdge
 * kind="bezier">` for parent → child links. Domain-specific behavior
 * lives here, not in the base:
 *
 * - **Auto-layout** — radial / horizontal / vertical positions are
 *   computed from the tree shape via the pure helpers in `./layout.js`.
 * - **Fold / unfold** — the +/- toggle on a non-leaf node flips
 *   `collapsed`, hiding (or revealing) the entire subtree.
 * - **Inline edit** — double-click any node body to enter an inline
 *   `<input>`; commit on Enter / blur, cancel on Escape.
 * - **Add child** — the `+` button on every node appends a new child
 *   ("New idea") and auto-expands the parent.
 *
 * Pan / zoom is owned by `<CanvasSurface>`; this wrapper never
 * re-implements those mechanics.
 *
 * Style is driven by `getClassMap()`. Inline styles are reserved for
 * canvas-space geometry and the optional accent border.
 *
 * @param props - Component props.
 * @returns The mind-map canvas element.
 * @example
 * ```tsx
 * const [root, setRoot] = useState<MindMapNode>({
 *   id: 'r', text: 'Topic', children: [
 *     { id: 'a', text: 'Idea A', children: [] },
 *     { id: 'b', text: 'Idea B', children: [] },
 *   ],
 * })
 * <MindMapCanvas root={root} onChange={setRoot} layout="radial" />
 * ```
 */
export function MindMapCanvas(props: MindMapCanvasProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()

  const {
    root: rootProp,
    onChange,
    layout = 'radial',
    initialViewport,
    width = 800,
    height = 600,
    nodeWidth = DEFAULT_NODE_WIDTH,
    nodeHeight = DEFAULT_NODE_HEIGHT,
    onNodeClick,
    onNodeEdit,
    className,
    children,
  } = props

  const controlled = typeof onChange === 'function'

  const [internalRoot, setInternalRoot] = useState<MindMapNode>(rootProp)
  const root = controlled ? rootProp : internalRoot

  const [edit] = useState(() => createCanvasInteraction<{ id: string; text: string }>())
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState<string>('')
  const editInputRef = useRef<ElementHandle>(null)

  // Move focus into the freshly-mounted inline editor (the WAI-ARIA
  // inline-edit pattern) without `autoFocus`, which jsx-a11y forbids.
  useEffect(() => {
    if (editingId != null) editInputRef.current?.focus()
  }, [editingId])

  /**
   * Push a tree mutation through either the controlled callback or the
   * internal state mirror.
   *
   * @param next - The replacement root after the mutation.
   */
  const commit = useCallback(
    (next: MindMapNode) => {
      if (onChange) {
        onChange(next)
      } else {
        setInternalRoot(next)
      }
    },
    [onChange],
  )

  const layoutResult = useMemo(() => {
    const opts = {
      nodeWidth,
      nodeHeight,
      origin: { x: width / 2, y: height / 2 } satisfies Point,
    }
    if (layout === 'radial') return computeRadialPositions(root, opts)
    return computeHorizontalTreePositions(
      root,
      { ...opts, origin: { x: nodeWidth, y: height / 2 } },
      layout === 'vertical' ? 'vertical' : 'horizontal',
    )
  }, [root, layout, width, height, nodeWidth, nodeHeight])

  const { positions, edges, visibleNodes } = layoutResult

  /** Claims the inline editor and seeds its draft from the node. */
  function beginEdit(node: MindMapNode): void {
    if (edit.active?.id === node.id) return
    edit.take()
    if (!edit.begin({ id: node.id, text: node.text })) return
    setEditingId(node.id)
    setEditingDraft(node.text)
  }

  /** Records the latest field value before a key or blur settles the edit. */
  function updateDraft(text: string): void {
    if (!edit.active) return
    edit.active.text = text
    setEditingDraft(text)
  }

  /** Retires the editor before updating the tree and notifying observers. */
  function commitEdit(): void {
    const draft = edit.take()
    if (!draft) return
    setEditingId(null)
    setEditingDraft('')
    commit(setNodeText(root, draft.id, draft.text))
    onNodeEdit?.(draft.id, draft.text)
  }

  /** Discards the draft and closes the field. */
  function cancelEdit(): void {
    edit.take()
    setEditingId(null)
    setEditingDraft('')
  }

  /** Commits or cancels the edit without interrupting composition. */
  function onEditKeyDown(event: TextFieldKeyEvent): void {
    if (event.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commitEdit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancelEdit()
    }
  }

  // Compute edge endpoints by reading positions; positions are top-left,
  // edges connect parent-right-center → child-left-center (horizontal),
  // and node-center → node-center (radial / vertical) so the bezier
  // looks natural in every layout.
  const edgeEndpoints = useMemo(() => {
    return edges.flatMap((e) => {
      const p = positions.get(e.parentId)
      const c = positions.get(e.childId)
      if (!p || !c) return []
      const fromCenter: Point = { x: p.x + nodeWidth / 2, y: p.y + nodeHeight / 2 }
      const toCenter: Point = { x: c.x + nodeWidth / 2, y: c.y + nodeHeight / 2 }
      return { id: `${e.parentId}->${e.childId}`, from: fromCenter, to: toCenter }
    })
  }, [edges, positions, nodeWidth, nodeHeight])

  const surfaceAriaLabel = t('mindMap.aria.canvas', {}, { defaultValue: 'Mind map canvas' })
  const collapseLabel = t('mindMap.action.collapse', {}, { defaultValue: 'Collapse subtree' })
  const expandLabel = t('mindMap.action.expand', {}, { defaultValue: 'Expand subtree' })
  const addChildLabel = t('mindMap.action.addChild', {}, { defaultValue: 'Add child node' })
  const newChildText = t('mindMap.defaults.newChild', {}, { defaultValue: 'New idea' })
  const editAriaLabel = t('mindMap.aria.edit', {}, { defaultValue: 'Edit node text' })

  return (
    <Box
      as="div"
      data-mol-id="mind-map-canvas"
      data-mind-map-layout={layout}
      className={cm.cn(cm.position('relative'), className)}
    >
      <CanvasSurface
        width={width}
        height={height}
        initialViewport={initialViewport}
        ariaLabel={surfaceAriaLabel}
      >
        {edgeEndpoints.map((e) => (
          <CanvasEdge key={e.id} from={e.from} to={e.to} kind="bezier" />
        ))}

        {visibleNodes.map((node) => {
          const pos = positions.get(node.id)
          if (!pos) return null
          const isEditing = editingId === node.id
          const hasChildren = node.children.length > 0
          // node.color drives an inset accent bar on the body (DESIGN.md →
          // "Accent bars"); the recipe's class carries the left padding.
          const accentStyle = node.color ? { '--mol-accent': node.color } : {}
          const bodyStyle: WebStyle = {
            ...accentStyle,
            width: '100%',
            height: '100%',
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            padding: node.color ? '0 8px 0 30px' : '0 8px',
            flexDirection: undefined,
          }
          return (
            <CanvasNode
              key={node.id}
              id={node.id}
              position={pos}
              size={{ width: nodeWidth, height: nodeHeight }}
              onSelect={(_id, event) => {
                if (edit.active?.id === node.id) return
                if ('detail' in event && typeof event.detail === 'number' && event.detail >= 2) {
                  beginEdit(node)
                  return
                }
                onNodeClick?.(node)
              }}
              secondaryAction={
                isEditing ? undefined : { label: editAriaLabel, run: () => beginEdit(node) }
              }
            >
              <Box
                as="div"
                data-mol-id={`mind-map-node-body-${node.id}`}
                className={cm.cn(
                  cm.surface,
                  cm.borderAll,
                  cm.cursorPointer,
                  node.color && cm.accentCard({ tone: 'custom' }),
                )}
                style={{ flexDirection: 'row', paddingLeft: node.color ? 30 : 8, paddingRight: 8 }}
                webStyle={{
                  ...bodyStyle,
                  paddingLeft: undefined,
                  paddingRight: undefined,
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  beginEdit(node)
                }}
              >
                {isEditing ? (
                  <TextField
                    as="input"
                    ref={editInputRef}
                    aria-label={editAriaLabel}
                    data-mol-id={`mind-map-node-input-${node.id}`}
                    value={editingDraft}
                    onValueChange={updateDraft}
                    onBlur={commitEdit}
                    onKeyDown={onEditKeyDown}
                    webStyle={{
                      width: '100%',
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      font: 'inherit',
                      color: 'inherit',
                    }}
                  />
                ) : (
                  <Text as="span" data-mol-id={`mind-map-node-text-${node.id}`}>
                    {node.text}
                  </Text>
                )}

                {hasChildren ? (
                  <Pressable
                    as="button"
                    type="button"
                    aria-label={node.collapsed ? expandLabel : collapseLabel}
                    aria-expanded={!node.collapsed}
                    data-mol-id={`mind-map-node-toggle-${node.id}`}
                    // Icon-only node chrome: a 20px glyph inside a node card,
                    // so it stays bespoke — but the corner rounding is the
                    // ClassMap's, not an off-scale inline `borderRadius: 4`,
                    // and the touch floor comes from the ClassMap too.
                    className={cm.cn(cm.cursorPointer, cm.roundedFull, cm.touchTargetCompact)}
                    onClick={(e) => {
                      e.stopPropagation()
                      commit(toggleCollapsed(root, node.id))
                    }}
                    style={{
                      marginLeft: 'auto',
                      width: 20,
                      height: 20,
                    }}
                  >
                    {node.collapsed ? '+' : '−'}
                  </Pressable>
                ) : null}

                <Pressable
                  as="button"
                  type="button"
                  aria-label={addChildLabel}
                  data-mol-id={`mind-map-node-add-${node.id}`}
                  // Same icon-only node chrome as the collapse toggle above.
                  className={cm.cn(cm.cursorPointer, cm.roundedFull, cm.touchTargetCompact)}
                  onClick={(e) => {
                    e.stopPropagation()
                    const newId = `${node.id}-c-${Date.now()}-${Math.floor(Math.random() * 1000)}`
                    commit(
                      addChild(root, node.id, {
                        id: newId,
                        text: newChildText,
                        children: [],
                      }),
                    )
                  }}
                  style={{
                    marginLeft: hasChildren ? 4 : 'auto',
                    width: 20,
                    height: 20,
                  }}
                >
                  +
                </Pressable>
              </Box>
            </CanvasNode>
          )
        })}
      </CanvasSurface>
      {children}
    </Box>
  )
}
