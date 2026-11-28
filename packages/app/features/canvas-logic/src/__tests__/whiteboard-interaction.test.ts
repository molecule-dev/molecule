import { expect, it } from 'vitest'

import {
  createWhiteboardInteraction,
  type WhiteboardInteractionState,
} from '../whiteboard-interaction.js'
import type { WhiteboardSnapshot } from '../whiteboard-types.js'

it('commits cancelled ink once even when the receiver releases the same gesture', () => {
  const changes: WhiteboardSnapshot[] = []
  const state: WhiteboardInteractionState = {
    viewport: { x: 40, y: -20, zoom: 2 },
    tool: 'pen',
    strokes: [],
    shapes: [],
    stickyNotes: [],
    onChange(change) {
      changes.push(change)
      if (changes.length === 1) drawing.onEnd()
    },
  }
  const drawing = createWhiteboardInteraction(
    () => state,
    () => undefined,
    () => 'Note',
  )

  drawing.onStart({ x: 100, y: 100 })
  drawing.onMove({ x: 140, y: 120 })
  drawing.onCancel()

  expect(changes).toHaveLength(1)
  expect(changes[0]?.strokes).toEqual([
    {
      id: expect.any(String),
      kind: 'pen',
      points: [
        { x: 90, y: 30 },
        { x: 110, y: 40 },
      ],
      color: '#1f2937',
      width: 2,
    },
  ])
})
