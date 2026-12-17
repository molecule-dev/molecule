/**
 * Turso's declaration must be complete, and its SUPPORT values must be the
 * SQLite engine's — Turso runs libSQL, a SQLite fork, so a value that drifts
 * would either refuse a supported selection or promise one the engine cannot
 * honour. The notes are provider-specific (the bond's per-stream pragma).
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { sqlCapabilities } from '../capabilities.js'

/** The compatibility vocabulary (the core subpath is types-only by design). */
const SQL_FEATURES = ['fk-referential-action', 'partial-index', 'unique-partial-index'] as const

describe('sqlCapabilities (turso)', () => {
  it('declares every SQL feature the contract defines', () => {
    expect(Object.keys(sqlCapabilities).sort()).toEqual([...SQL_FEATURES].sort())
  })

  it('declares native support for each, as the SQLite engine provides', () => {
    for (const feature of SQL_FEATURES) {
      expect(sqlCapabilities[feature]?.support, feature).toBe('native')
    }
  })

  it('gives every declaration a provider-specific note', () => {
    for (const feature of SQL_FEATURES) {
      const note = sqlCapabilities[feature]?.note ?? ''
      expect(note.length).toBeGreaterThan(20)
      expect(note).toMatch(/Turso/)
    }
    expect(sqlCapabilities['fk-referential-action']?.note).toContain('PRAGMA foreign_keys = ON')
  })
})
