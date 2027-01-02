import type { MarginNote, MarginNoteKind, MarginNotesBlock, MarginNotesRow } from './types.js'

/**
 * Groups blocks into reading-order rows, placing each note once in its first row.
 *
 * Consecutive blocks with the same `section` share one row; changing `section` starts a new row.
 * Otherwise, rows extend while covered by an opening non-`'tap'` note; `'tap'` and mid-row notes
 * never extend rows.
 *
 * @param blocks - Blocks in reading order.
 * @param notes - Referenced notes; unknown ids are ignored.
 * @param kinds - Note kinds (`panel: 'tap'` never extends a row).
 * @returns Layout rows in reading order.
 */
export function buildRows(
  blocks: MarginNotesBlock[],
  notes: MarginNote[] = [],
  kinds: MarginNoteKind[] = [],
): MarginNotesRow[] {
  blocks = mergeRepeatedNotes(blocks, notes)
  const byId = new Map(notes.map((n) => [n.id, n]))
  const paragraphKinds = new Set(kinds.filter((k) => k.panel === 'tap').map((k) => k.id))
  const extendsRow = (id: string): boolean => !paragraphKinds.has(byId.get(id)!.kind)
  const known = (ids: string[] | undefined): string[] =>
    [...new Set(ids ?? [])].filter((id) => byId.has(id))
  const key = (ids: string[]): string => [...ids].sort().join('\u0000')
  const rows: MarginNotesRow[] = []
  const placed = new Set<string>()
  let current: MarginNotesRow | null = null
  let currentKey = ''
  let opening: string[] = []
  for (const block of blocks) {
    const ids = known(block.noteIds)
    const k = key(ids)
    const hasExplicitSection = block.section !== undefined
    const stillCovered =
      current !== null && ids.some((id) => opening.includes(id) && extendsRow(id))
    const sameRow = hasExplicitSection
      ? current !== null && current.section === block.section
      : current !== null && current.section === undefined && (k === currentKey || stillCovered)
    if (current && sameRow) {
      current.blocks.push(block)
      for (const id of ids) {
        if (!current.noteIds.includes(id)) current.noteIds.push(id)
        if (placed.has(id)) continue
        placed.add(id)
        current.notes.push(byId.get(id)!)
      }
      continue
    }
    current = {
      id: block.id,
      ...(hasExplicitSection ? { section: block.section } : {}),
      blocks: [block],
      notes: [],
      noteIds: [...ids],
    }
    currentKey = k
    opening = ids
    for (const id of ids) {
      if (placed.has(id)) continue
      placed.add(id)
      current.notes.push(byId.get(id)!)
    }
    rows.push(current)
  }
  return rows
}

/**
 * Deduplicates identical notes (`kind`, `label`, trimmed `html`, `groupKey`) across consecutive
 * blocks by remapping later blocks (and `targetsInHtml` `data-mn-notes`) to the first note's id
 * unless `merge === false`. Reappearing after a gap keeps its own note.
 *
 * @param blocks - Blocks in reading order.
 * @param notes - Notes referenced by `blocks`.
 * @returns Blocks with consecutive duplicate note ids remapped.
 */
export function mergeRepeatedNotes(
  blocks: MarginNotesBlock[],
  notes: MarginNote[] = [],
): MarginNotesBlock[] {
  const byId = new Map(notes.map((n) => [n.id, n]))
  const content = (n: MarginNote): string => {
    if (n.merge === false) return `id\u0000${n.id}`
    const group = n.groupKey !== undefined ? `\u0000group:${n.groupKey}` : ''
    return `${n.kind}\u0000${n.label ?? ''}\u0000${n.html.trim()}${group}`
  }
  // Content → id of the note the PREVIOUS block showed for it.
  let previous = new Map<string, string>()
  return blocks.map((block) => {
    const current = new Map<string, string>()
    const remapped = new Map<string, string>()
    let changed = false
    const noteIds = (block.noteIds ?? []).map((id) => {
      const note = byId.get(id)
      if (!note) return id
      const key = content(note)
      const first = previous.get(key)
      const use = first ?? id
      if (use !== id) {
        changed = true
        remapped.set(id, use)
      }
      if (!current.has(key)) current.set(key, use)
      return use
    })
    previous = current
    if (!changed) return block
    // Keep embedded data-mn-notes attributes in sync when targetsInHtml blocks remap merged IDs.
    const html =
      block.targetsInHtml && remapped.size > 0
        ? block.html.replace(
            /\bdata-mn-notes=(["'])([^"']*)\1/g,
            (_m, quote: string, val: string) => {
              const updated = [
                ...new Set(
                  val
                    .split(/\s+/)
                    .filter(Boolean)
                    .map((tok) => remapped.get(tok) ?? tok),
                ),
              ].join(' ')
              return `data-mn-notes=${quote}${updated}${quote}`
            },
          )
        : block.html
    return { ...block, html, noteIds: [...new Set(noteIds)] }
  })
}

/**
 * The kinds shown before the reader touches a switch.
 *
 * @param kinds - The switchable kinds.
 * @returns The ids of the kinds that default on.
 */
export function defaultShownKinds(kinds: { id: string; defaultOn?: boolean }[] = []): string[] {
  return kinds.filter((k) => k.defaultOn !== false).map((k) => k.id)
}
