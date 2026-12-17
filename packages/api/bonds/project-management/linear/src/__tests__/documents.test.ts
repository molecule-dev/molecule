/**
 * Tests that every GraphQL document is static and that input only ever
 * travels in variables.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import * as documents from '../documents.js'
import { provider } from '../index.js'
import {
  callAt,
  connection,
  dataResponse,
  ISSUE_ID,
  issueNode,
  respondWith,
  TEAM_ID,
  useLinearTestEnv,
} from './helpers.js'

/** Every exported GraphQL document, by export name. */
const DOCUMENTS = Object.entries(documents).filter(
  (entry): entry is [string, string] => typeof entry[1] === 'string',
)

/** A title built to break out of a string-interpolated query. */
const HOSTILE = 'x") { id } } mutation Evil { issueDelete(id: "ENG-1") { success } } #${'

describe('GraphQL documents', () => {
  useLinearTestEnv()

  it('exports the eight operation documents', () => {
    expect(DOCUMENTS.map(([name]) => name).sort()).toEqual([
      'ADD_COMMENT',
      'CREATE_ISSUE',
      'DELETE_ISSUE',
      'GET_ISSUE',
      'LIST_ISSUES',
      'LIST_PROJECTS',
      'LIST_TEAMS',
      'UPDATE_ISSUE',
    ])
  })

  it.each(DOCUMENTS)(
    '%s declares every variable it uses, and uses every one it declares',
    (_name, doc) => {
      const header = /^\s*(?:query|mutation)\s+\w+\s*\(([^)]*)\)/.exec(doc)
      expect(header, 'a named operation with a variable list').not.toBeNull()
      const declared = new Set([...(header?.[1] ?? '').matchAll(/\$(\w+)\s*:/g)].map((m) => m[1]))
      const body = doc.slice(header?.[0].length ?? 0)
      const used = new Set([...body.matchAll(/\$(\w+)/g)].map((m) => m[1]))

      expect([...used].sort()).toEqual([...declared].sort())
      expect(declared.size).toBeGreaterThan(0)
    },
  )

  it.each(DOCUMENTS)(
    '%s holds no leftover interpolation and is a single operation',
    (_name, doc) => {
      expect(doc).not.toContain('${')
      expect(doc.match(/\b(?:query|mutation)\s+\w+/g)).toHaveLength(1)
    },
  )

  it('sends hostile input only inside variables, leaving the document byte-for-byte static', async () => {
    respondWith(
      dataResponse({ issueCreate: { success: true, issue: issueNode({ title: HOSTILE }) } }),
      dataResponse({ issueUpdate: { success: true, issue: issueNode() } }),
      dataResponse({ commentCreate: { success: true, comment: { id: 'c', body: HOSTILE } } }),
      dataResponse({ issues: connection([]) }),
    )

    await provider.createIssue({ teamId: TEAM_ID, title: HOSTILE, description: HOSTILE })
    await provider.updateIssue(ISSUE_ID, { title: HOSTILE })
    await provider.addComment(ISSUE_ID, HOSTILE)
    await provider.listIssues({ teamId: TEAM_ID, cursor: HOSTILE })

    expect(callAt(0).query).toBe(documents.CREATE_ISSUE)
    expect(callAt(0).variables).toEqual({
      input: { teamId: TEAM_ID, title: HOSTILE, description: HOSTILE },
    })
    expect(callAt(1).query).toBe(documents.UPDATE_ISSUE)
    expect(callAt(1).variables).toEqual({ id: ISSUE_ID, input: { title: HOSTILE } })
    expect(callAt(2).query).toBe(documents.ADD_COMMENT)
    expect(callAt(2).variables).toEqual({ input: { issueId: ISSUE_ID, body: HOSTILE } })
    expect(callAt(3).query).toBe(documents.LIST_ISSUES)
    expect(callAt(3).variables).toMatchObject({ after: HOSTILE })
    for (let i = 0; i < 4; i += 1) expect(callAt(i).query).not.toContain('Evil')
  })
})
