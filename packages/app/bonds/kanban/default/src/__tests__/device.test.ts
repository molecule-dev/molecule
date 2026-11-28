import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('isolates structured card snapshots without a runtime structuredClone', async () => {
  vi.stubGlobal('structuredClone', undefined)
  vi.stubGlobal('PerformanceMark', undefined)
  vi.stubGlobal('DOMException', undefined)
  const { createDefaultProvider } = await import('../native.js')
  const buffer = new ArrayBuffer(4)
  const data = {
    buffer,
    view: new DataView(buffer, 1, 2),
    history: new Map([['created', new Date('2026-05-06T00:00:00Z')]]),
    links: new Set<object>(),
  }
  data.view.setUint8(0, 42)
  data.links.add(data)
  const board = createDefaultProvider({ cloneCardData: true }).createBoard({
    columns: [{ id: 'todo', title: 'To Do', cards: [{ id: 'task', data }] }],
    onCardMove: vi.fn(),
  })

  const snapshot = () => board.findCard('task')?.card.data
  expect(snapshot).not.toThrow()
  const cloned = snapshot()
  if (!cloned) throw new Error('Expected a card snapshot')
  expect(cloned).not.toBe(data)
  expect(cloned.links.has(cloned)).toBe(true)
  expect(cloned.history.get('created')).toStrictEqual(data.history.get('created'))
  expect(cloned.history.get('created')).not.toBe(data.history.get('created'))
  expect(cloned.view.buffer).toBe(cloned.buffer)
  expect(cloned.view.byteOffset).toBe(1)
  expect(cloned.view.getUint8(0)).toBe(42)
  cloned.view.setUint8(0, 99)
  expect(snapshot()?.view.getUint8(0)).toBe(42)
})
