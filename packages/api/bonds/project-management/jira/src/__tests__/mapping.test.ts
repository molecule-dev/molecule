/**
 * Tests for mapping Jira resources to the interface types and back.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { JiraApiError } from '../index.js'
import {
  browseUrl,
  isoTimestamp,
  JIRA_PRIORITY_NAMES,
  priorityFromJira,
  toIssue,
  toJiraFields,
  toProject,
  toTeam,
} from '../mapping.js'
import {
  adfDoc,
  EPIC_ID,
  ISSUE_ID,
  issueNode,
  mappedIssue,
  SITE,
  TASK_TYPE_ID,
  useJiraTestEnv,
} from './helpers.js'

describe('priority mapping', () => {
  it('writes 1–4 as Jira’s default priority names', () => {
    expect(JIRA_PRIORITY_NAMES).toEqual({ 1: 'Highest', 2: 'High', 3: 'Medium', 4: 'Low' })
  })

  it.each([
    ['Highest', 1],
    ['Blocker', 1],
    ['critical', 1],
    ['High', 2],
    ['Major', 2],
    ['Medium', 3],
    ['Normal', 3],
    ['Low', 4],
    ['Minor', 4],
    ['Lowest', 4],
    [' TRIVIAL ', 4],
  ])('reads %j as %i', (name, expected) => {
    expect(priorityFromJira({ id: '1', name })).toBe(expected)
  })

  it('reads no priority (null) as 0 and an unknown or absent one as undefined', () => {
    expect(priorityFromJira(null)).toBe(0)
    expect(priorityFromJira({ name: 'P1 - Sev A' })).toBeUndefined()
    expect(priorityFromJira({ id: '3' })).toBeUndefined()
    expect(priorityFromJira(undefined)).toBeUndefined()
  })

  it('round-trips every written priority', () => {
    for (const value of [1, 2, 3, 4] as const) {
      expect(priorityFromJira({ name: JIRA_PRIORITY_NAMES[value] })).toBe(value)
    }
  })
})

describe('isoTimestamp', () => {
  it('converts Jira’s offset format to ISO 8601 UTC', () => {
    expect(isoTimestamp('2026-12-01T10:00:00.000+0000')).toBe('2026-12-01T10:00:00.000Z')
    expect(isoTimestamp('2026-12-01T10:00:00.000+0530')).toBe('2026-12-01T04:30:00.000Z')
    expect(isoTimestamp('2026-12-01T10:00:00.000-0800')).toBe('2026-12-01T18:00:00.000Z')
    expect(isoTimestamp('2026-12-01T10:00:00.000Z')).toBe('2026-12-01T10:00:00.000Z')
  })

  it('gives undefined for an absent or unreadable value', () => {
    expect(isoTimestamp(undefined)).toBeUndefined()
    expect(isoTimestamp('')).toBeUndefined()
    expect(isoTimestamp('yesterday')).toBeUndefined()
    expect(isoTimestamp(1766000000000)).toBeUndefined()
  })
})

describe('toIssue', () => {
  useJiraTestEnv()

  it('maps every field', () => {
    expect(toIssue('getIssue', issueNode(), SITE)).toEqual(mappedIssue)
  })

  it('encodes the key in the browse URL', () => {
    expect(browseUrl(SITE, 'ENG-1')).toBe(`${SITE}/browse/ENG-1`)
  })

  it('leaves out what Jira has not set', () => {
    expect(
      toIssue(
        'getIssue',
        issueNode({
          description: null,
          priority: { name: 'Custom' },
          status: null,
          project: null,
          parent: undefined,
          assignee: null,
          labels: null,
          created: null,
          updated: 'garbage',
        }),
        SITE,
      ),
    ).toEqual({
      id: ISSUE_ID,
      identifier: 'ENG-123',
      title: 'Checkout button does nothing on Safari',
      labels: [],
      url: `${SITE}/browse/ENG-123`,
    })
  })

  it('reads no priority as 0 and a blank ADF description as none', () => {
    const issue = toIssue('getIssue', issueNode({ priority: null, description: adfDoc(' ') }), SITE)
    expect(issue.priority).toBe(0)
    expect(issue).not.toHaveProperty('description')
  })

  it('takes projectId only from an epic-level parent', () => {
    const subtask = issueNode({
      issuetype: { id: '10006', name: 'Subtask', hierarchyLevel: -1, subtask: true },
      parent: {
        id: '10042',
        key: 'ENG-123',
        fields: { issuetype: { id: TASK_TYPE_ID, name: 'Task', hierarchyLevel: 0 } },
      },
    })
    expect(toIssue('getIssue', subtask, SITE)).not.toHaveProperty('projectId')

    const epicUnderInitiative = issueNode({
      issuetype: { id: '10005', name: 'Epic', hierarchyLevel: 1 },
      parent: { id: '10900', key: 'ENG-9', fields: { issuetype: { hierarchyLevel: 2 } } },
    })
    expect(toIssue('getIssue', epicUnderInitiative, SITE)).not.toHaveProperty('projectId')
  })

  it('falls back to the issue’s own level when the parent omits its issue type', () => {
    const standard = issueNode({ parent: { id: EPIC_ID, key: 'ENG-1' } })
    expect(toIssue('getIssue', standard, SITE).projectId).toBe(EPIC_ID)

    const subtask = issueNode({
      issuetype: { id: '10006', hierarchyLevel: -1, subtask: true },
      parent: { id: '10042', key: 'ENG-123' },
    })
    expect(toIssue('getIssue', subtask, SITE)).not.toHaveProperty('projectId')
  })

  it('keeps only non-empty string labels', () => {
    expect(
      toIssue('getIssue', issueNode({ labels: ['a', '', 3, null, 'b'] }), SITE).labels,
    ).toEqual(['a', 'b'])
  })

  it.each([
    ['not an object', 'x'],
    ['no id', { key: 'ENG-1', fields: { summary: 's' } }],
    ['no key', { id: '1', fields: { summary: 's' } }],
    ['no fields', { id: '1', key: 'ENG-1' }],
    ['no summary', { id: '1', key: 'ENG-1', fields: {} }],
  ])('throws an invalid-response JiraApiError for an issue with %s', (_case, node) => {
    expect(() => toIssue('getIssue', node, SITE)).toThrow(JiraApiError)
    expect(() => toIssue('getIssue', node, SITE)).toThrow(/an issue with id, key and a summary/)
  })
})

describe('toTeam and toProject', () => {
  useJiraTestEnv()

  it('maps a Jira project to a team', () => {
    expect(toTeam('listTeams', { id: '10000', key: 'ENG', name: 'Engineering', x: 1 })).toEqual({
      id: '10000',
      key: 'ENG',
      name: 'Engineering',
    })
    expect(() => toTeam('listTeams', { id: '10000', key: 'ENG' })).toThrow(JiraApiError)
    expect(() => toTeam('listTeams', null)).toThrow(/a project with id, key and name/)
  })

  it('maps an epic to a project', () => {
    expect(
      toProject(
        'listProjects',
        {
          id: EPIC_ID,
          key: 'ENG-1',
          fields: {
            summary: 'Checkout revamp',
            description: adfDoc('Make checkout work everywhere'),
            status: { id: '3', name: 'In Progress' },
          },
        },
        SITE,
      ),
    ).toEqual({
      id: EPIC_ID,
      name: 'Checkout revamp',
      description: 'Make checkout work everywhere',
      state: 'In Progress',
      url: `${SITE}/browse/ENG-1`,
    })
    expect(
      toProject('listProjects', { id: EPIC_ID, key: 'ENG-1', fields: { summary: 'Bare' } }, SITE),
    ).toEqual({ id: EPIC_ID, name: 'Bare', url: `${SITE}/browse/ENG-1` })
  })
})

describe('toJiraFields', () => {
  it('converts every write field', () => {
    expect(
      toJiraFields(
        {
          title: 'T',
          description: 'Line 1\nLine 2',
          priority: 1,
          stateId: '10010',
          projectId: EPIC_ID,
          assigneeId: 'acc-1',
          labelIds: ['bug'],
        },
        'create',
      ),
    ).toEqual({
      summary: 'T',
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Line 1' },
              { type: 'hardBreak' },
              { type: 'text', text: 'Line 2' },
            ],
          },
        ],
      },
      priority: { name: 'Highest' },
      parent: { id: EPIC_ID },
      assignee: { accountId: 'acc-1' },
      labels: ['bug'],
    })
  })

  it('leaves out a blank description and priority 0 on create', () => {
    expect(toJiraFields({ description: '  ', priority: 0 }, 'create')).toEqual({})
  })

  it('clears a blank description and priority 0 on update', () => {
    expect(toJiraFields({ description: '', priority: 0 }, 'update')).toEqual({
      description: null,
      priority: null,
    })
  })

  it('sends an empty label list to clear the labels', () => {
    expect(toJiraFields({ labelIds: [] }, 'update')).toEqual({ labels: [] })
  })
})
