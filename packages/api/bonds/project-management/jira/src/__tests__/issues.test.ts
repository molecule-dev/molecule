/**
 * Tests for the issue and comment operations: requests sent, mapping, input
 * checks, transitions, not-found handling and partial failures.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { JIRA_PREFERRED_ISSUE_TYPE, JiraApiError, provider, textToAdf } from '../index.js'
import { ISSUE_FIELDS } from '../mapping.js'
import {
  ACCOUNT_ID,
  adfDoc,
  BUG_TYPE_ID,
  callAt,
  callLines,
  COMMENT_ID,
  DONE_STATE_ID,
  emptyResponse,
  EPIC_ID,
  EPIC_TYPE_ID,
  errorResponse,
  ISSUE_ID,
  issueNode,
  issueNotFound,
  jsonResponse,
  mappedIssue,
  mockFetch,
  projectNode,
  rejectionOf,
  respondWith,
  searchPage,
  STATE_ID,
  SUBTASK_TYPE_ID,
  TASK_TYPE_ID,
  TEAM_ID,
  untyped,
  useJiraTestEnv,
} from './helpers.js'

const API = '/rest/api/3'

/** Jira's transitions answer: each target status by id and name. */
const transitionsResponse = (
  ...targets: [transitionId: string, statusId: string, name: string][]
) =>
  jsonResponse(200, {
    transitions: targets.map(([id, statusId, name]) => ({
      id,
      name: `Move to ${name}`,
      to: { id: statusId, name },
      isAvailable: true,
    })),
  })

describe('createIssue', () => {
  useJiraTestEnv()

  it('picks the project’s Task type, sends every field and reads the created issue back', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123', self: 'x' }),
      jsonResponse(200, issueNode()),
    )

    await expect(
      provider.createIssue({
        teamId: TEAM_ID,
        title: 'Checkout button does nothing on Safari',
        description: 'Steps to reproduce\n\nOpen checkout',
        priority: 2,
        projectId: EPIC_ID,
        assigneeId: ACCOUNT_ID,
        labelIds: ['bug', 'safari'],
      }),
    ).resolves.toEqual(mappedIssue)

    expect(JIRA_PREFERRED_ISSUE_TYPE).toBe('Task')
    expect(callLines()).toEqual([
      `GET ${API}/project/${TEAM_ID}`,
      `POST ${API}/issue`,
      `GET ${API}/issue/${ISSUE_ID}`,
    ])
    expect(callAt(1).body).toEqual({
      fields: {
        project: { id: TEAM_ID },
        issuetype: { id: TASK_TYPE_ID },
        summary: 'Checkout button does nothing on Safari',
        description: textToAdf('Steps to reproduce\n\nOpen checkout'),
        priority: { name: 'High' },
        parent: { id: EPIC_ID },
        assignee: { accountId: ACCOUNT_ID },
        labels: ['bug', 'safari'],
      },
    })
    expect(callAt(2).query.get('fields')).toBe(ISSUE_FIELDS.join(','))
  })

  it('sends only the required fields for a minimal issue (priority 0 and a blank description left out)', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      jsonResponse(200, issueNode()),
    )

    await provider.createIssue({ teamId: TEAM_ID, title: 'Bug', priority: 0, description: ' ' })

    expect(callAt(1).body).toEqual({
      fields: { project: { id: TEAM_ID }, issuetype: { id: TASK_TYPE_ID }, summary: 'Bug' },
    })
  })

  it('falls back to the first standard type when the project has no "Task" (never an epic or sub-task)', async () => {
    respondWith(
      jsonResponse(
        200,
        projectNode([
          { id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1, subtask: false },
          { id: SUBTASK_TYPE_ID, name: 'Task', hierarchyLevel: -1, subtask: true },
          { id: BUG_TYPE_ID, name: 'Bug', hierarchyLevel: 0, subtask: false },
          { id: '10007', name: 'Story', hierarchyLevel: 0, subtask: false },
        ]),
      ),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      jsonResponse(200, issueNode()),
    )

    await provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })

    expect(callAt(1).body).toMatchObject({ fields: { issuetype: { id: BUG_TYPE_ID } } })
  })

  it('matches "task" case-insensitively', async () => {
    respondWith(
      jsonResponse(
        200,
        projectNode([
          { id: BUG_TYPE_ID, name: 'Bug', hierarchyLevel: 0 },
          { id: TASK_TYPE_ID, name: ' TASK ', hierarchyLevel: 0 },
        ]),
      ),
      jsonResponse(201, { id: ISSUE_ID }),
      jsonResponse(200, issueNode()),
    )

    await provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })

    expect(callAt(1).body).toMatchObject({ fields: { issuetype: { id: TASK_TYPE_ID } } })
  })

  it('throws before creating when the project has no standard issue type', async () => {
    respondWith(
      jsonResponse(200, projectNode([{ id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1 }])),
    )

    const error = await rejectionOf(() => provider.createIssue({ teamId: TEAM_ID, title: 'Bug' }))

    expect(error).toBeInstanceOf(JiraApiError)
    expect((error as Error).message).toMatch(/no standard issue type/)
    expect(callLines()).toEqual([`GET ${API}/project/${TEAM_ID}`])
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'JiraNoStandardIssueType' } }),
    )
  })

  it('throws for a project response without issue types, and for an unknown project', async () => {
    respondWith(
      jsonResponse(200, { id: TEAM_ID, key: 'ENG' }),
      errorResponse(404, ["No project could be found with key '99999'."]),
    )

    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })).rejects.toThrow(
      /a project with its issue types/,
    )
    await expect(provider.createIssue({ teamId: '99999', title: 'Bug' })).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/No project could be found/),
    })
  })

  it('surfaces Jira’s field errors when it rejects the issue', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      errorResponse(400, [], { assignee: 'User cannot be assigned issues.' }),
    )

    const error = await rejectionOf(() =>
      provider.createIssue({ teamId: TEAM_ID, title: 'Bug', assigneeId: ACCOUNT_ID }),
    )

    expect(error).toMatchObject({
      status: 400,
      fieldErrors: { assignee: 'User cannot be assigned issues.' },
      issueId: undefined,
    })
  })

  it('throws when the create answer has no id', async () => {
    respondWith(jsonResponse(200, projectNode()), jsonResponse(201, { key: 'ENG-1' }))

    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })).rejects.toThrow(
      /a created issue with an id/,
    )
  })

  it('moves the new issue to stateId through the matching transition', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      transitionsResponse(['21', '10012', 'In Progress'], ['31', DONE_STATE_ID, 'Done']),
      emptyResponse(),
      jsonResponse(200, issueNode({ status: { id: DONE_STATE_ID, name: 'Done' } })),
    )

    const issue = await provider.createIssue({
      teamId: TEAM_ID,
      title: 'Bug',
      stateId: DONE_STATE_ID,
    })

    expect(issue).toMatchObject({ state: 'Done', stateId: DONE_STATE_ID })
    expect(callLines()).toEqual([
      `GET ${API}/project/${TEAM_ID}`,
      `POST ${API}/issue`,
      `GET ${API}/issue/${ISSUE_ID}/transitions`,
      `POST ${API}/issue/${ISSUE_ID}/transitions`,
      `GET ${API}/issue/${ISSUE_ID}`,
    ])
    expect(callAt(1).body).not.toHaveProperty('fields.status')
    expect(callAt(3).body).toEqual({ transition: { id: '31' } })
  })

  it('skips the transition when the issue is created in stateId already', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      transitionsResponse(['31', DONE_STATE_ID, 'Done']),
      jsonResponse(200, issueNode()),
      jsonResponse(200, issueNode()),
    )

    await expect(
      provider.createIssue({ teamId: TEAM_ID, title: 'Bug', stateId: STATE_ID }),
    ).resolves.toEqual(mappedIssue)
    expect(callLines().filter((line) => line.startsWith('POST'))).toEqual([`POST ${API}/issue`])
  })

  it('reports the created issue’s id when stateId cannot be reached', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      transitionsResponse(['21', '10012', 'In Progress']),
      jsonResponse(200, issueNode()),
    )

    const error = await rejectionOf(() =>
      provider.createIssue({ teamId: TEAM_ID, title: 'Bug', stateId: DONE_STATE_ID }),
    )

    expect(error).toBeInstanceOf(JiraApiError)
    expect(error).toMatchObject({ operation: 'createIssue', issueId: ISSUE_ID })
    expect((error as Error).message).toMatch(
      /^Jira createIssue created issue ENG-123 \(id 10042\) but could not finish: .*no transition from status "To Do" reaches stateId 10011; reachable states: In Progress \(10012\)\. The issue exists — do not create it again/,
    )
    expect((error as Error).cause).toBeInstanceOf(JiraApiError)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'JiraTransitionUnavailable' } }),
    )
  })

  it('reports the created issue’s id, keeping Jira’s details, when a later request fails', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID }),
      errorResponse(503, ['Service unavailable'], {}, { 'Retry-After': '5' }),
    )

    const error = await rejectionOf(() => provider.createIssue({ teamId: TEAM_ID, title: 'Bug' }))

    expect(error).toMatchObject({
      issueId: ISSUE_ID,
      status: 503,
      retryAfterSeconds: 5,
      errorMessages: ['Service unavailable'],
    })
    expect((error as Error).message).toMatch(/created issue 10042 \(id 10042\)/)
  })

  it('reports the created issue’s id when the read-back finds nothing', async () => {
    respondWith(
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      issueNotFound(),
    )

    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })).rejects.toMatchObject({
      issueId: ISSUE_ID,
      message: expect.stringMatching(/issue 10042 does not exist/),
    })
  })

  it.each([
    [{ teamId: 'ENG', title: 'x' }, /teamId must be a Jira project id .*not the project key/],
    [{ teamId: '', title: 'x' }, /teamId must be a Jira project id/],
    [{ teamId: TEAM_ID, title: '   ' }, /title must be a non-blank string/],
    [{ teamId: TEAM_ID }, /title must be a non-blank string/],
    [{ teamId: TEAM_ID, title: 'x', priority: 5 }, /priority must be an integer 0–4/],
    [{ teamId: TEAM_ID, title: 'x', priority: 1.5 }, /priority must be an integer 0–4/],
    [{ teamId: TEAM_ID, title: 'x', stateId: 'Done' }, /stateId must be a Jira status id/],
    [{ teamId: TEAM_ID, title: 'x', projectId: 'ENG-1' }, /projectId must be an epic’s id/],
    [{ teamId: TEAM_ID, title: 'x', assigneeId: 'mia@acme.com' }, /not an email/],
    [{ teamId: TEAM_ID, title: 'x', labelIds: 'bug' }, /labelIds must be an array/],
    [{ teamId: TEAM_ID, title: 'x', labelIds: ['two words'] }, /strings without spaces/],
    [{ teamId: TEAM_ID, title: 'x', description: 3 }, /description must be a string/],
    [{ teamId: TEAM_ID, title: 'x', labels: ['bug'] }, /no field "labels" — use labelIds/],
    [{ teamId: TEAM_ID, title: 'x', status: 'Done' }, /no field "status" — use stateId/],
    [{ teamId: TEAM_ID, title: 'x', summary: 'y' }, /no field "summary" — use title/],
    [{ teamId: TEAM_ID, title: 'x', parent: 'ENG-1' }, /no field "parent" — use projectId/],
    [
      { project: 'ENG', title: 'x' },
      /no field "project" — use teamId \(a Jira project is a PmTeam/,
    ],
    [{ teamId: TEAM_ID, title: 'x', issuetype: 'Bug' }, /the issue type is not an input/],
    [{ teamId: TEAM_ID, title: 'x', foo: 1 }, /no field "foo" — allowed: teamId, title/],
  ])('rejects %j with a TypeError before any request', async (input, message) => {
    const error = await rejectionOf(() => provider.createIssue(untyped(input)))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a non-object input', async () => {
    await expect(provider.createIssue(untyped(null))).rejects.toThrow(/input must be an object/)
    await expect(provider.createIssue(untyped([]))).rejects.toThrow(/input must be an object/)
  })
})

describe('getIssue', () => {
  useJiraTestEnv()

  it('reads an issue by id or key with the bond’s field selection', async () => {
    respondWith(jsonResponse(200, issueNode()), jsonResponse(200, issueNode()))

    await expect(provider.getIssue(ISSUE_ID)).resolves.toEqual(mappedIssue)
    await expect(provider.getIssue('eng-123')).resolves.toEqual(mappedIssue)

    expect(callAt(0).path).toBe(`${API}/issue/${ISSUE_ID}`)
    expect(callAt(0).query.get('fields')).toBe(ISSUE_FIELDS.join(','))
    expect(callAt(1).path).toBe(`${API}/issue/eng-123`)
  })

  it('resolves null on 404 without reporting a failure', async () => {
    respondWith(issueNotFound())

    await expect(provider.getIssue('ENG-999')).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it.each(['', 'ENG', '../admin', 'ENG-1 OR 1=1', '0', 'ENG-0', '10042/comment'])(
    'resolves null for %j, which cannot be an issue id, without a request',
    async (id) => {
      await expect(provider.getIssue(id)).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('throws a TypeError for a non-string id', async () => {
    await expect(provider.getIssue(untyped(10042))).rejects.toThrow(TypeError)
  })

  it('throws on any other failure', async () => {
    respondWith(errorResponse(500, ['boom']), jsonResponse(200, { id: ISSUE_ID }))

    await expect(provider.getIssue(ISSUE_ID)).rejects.toMatchObject({ status: 500 })
    await expect(provider.getIssue(ISSUE_ID)).rejects.toThrow(/an issue with id, key and a summary/)
  })
})

describe('updateIssue', () => {
  useJiraTestEnv()

  it('PUTs only the fields present, then reads the issue back', async () => {
    respondWith(emptyResponse(), jsonResponse(200, issueNode({ summary: 'New title' })))

    const issue = await provider.updateIssue('ENG-123', {
      title: 'New title',
      description: 'Updated\ndescription',
      priority: 4,
      projectId: EPIC_ID,
      assigneeId: ACCOUNT_ID,
      labelIds: [],
    })

    expect(issue.title).toBe('New title')
    expect(callLines()).toEqual([`PUT ${API}/issue/ENG-123`, `GET ${API}/issue/ENG-123`])
    expect(callAt(0).body).toEqual({
      fields: {
        summary: 'New title',
        description: textToAdf('Updated\ndescription'),
        priority: { name: 'Low' },
        parent: { id: EPIC_ID },
        assignee: { accountId: ACCOUNT_ID },
        labels: [],
      },
    })
  })

  it('clears the description and priority with "" and 0', async () => {
    respondWith(emptyResponse(), jsonResponse(200, issueNode()))

    await provider.updateIssue(ISSUE_ID, { description: '', priority: 0 })

    expect(callAt(0).body).toEqual({ fields: { description: null, priority: null } })
  })

  it('finds the transition BEFORE writing, then edits, transitions and reads back', async () => {
    respondWith(
      transitionsResponse(['21', '10012', 'In Progress'], ['31', DONE_STATE_ID, 'Done']),
      emptyResponse(),
      emptyResponse(),
      jsonResponse(200, issueNode({ status: { id: DONE_STATE_ID, name: 'Done' } })),
    )

    const issue = await provider.updateIssue(ISSUE_ID, { title: 'Fixed', stateId: DONE_STATE_ID })

    expect(issue).toMatchObject({ state: 'Done', stateId: DONE_STATE_ID })
    expect(callLines()).toEqual([
      `GET ${API}/issue/${ISSUE_ID}/transitions`,
      `PUT ${API}/issue/${ISSUE_ID}`,
      `POST ${API}/issue/${ISSUE_ID}/transitions`,
      `GET ${API}/issue/${ISSUE_ID}`,
    ])
    expect(callAt(1).body).toEqual({ fields: { summary: 'Fixed' } })
    expect(callAt(2).body).toEqual({ transition: { id: '31' } })
  })

  it('changes nothing when no transition reaches stateId, naming the reachable states', async () => {
    respondWith(
      jsonResponse(200, {
        transitions: [
          { id: '21', to: { id: '10012', name: 'In Progress' } },
          { id: '41', to: { id: DONE_STATE_ID, name: 'Done' }, isAvailable: false },
          { id: '51', to: null },
        ],
      }),
      jsonResponse(200, issueNode()),
    )

    const error = await rejectionOf(() =>
      provider.updateIssue(ISSUE_ID, { title: 'x', stateId: DONE_STATE_ID }),
    )

    expect(error).toBeInstanceOf(JiraApiError)
    expect((error as Error).message).toBe(
      'Jira updateIssue: no transition from status "To Do" reaches stateId 10011; reachable ' +
        'states: In Progress (10012)',
    )
    expect(callLines()).toEqual([
      `GET ${API}/issue/${ISSUE_ID}/transitions`,
      `GET ${API}/issue/${ISSUE_ID}`,
    ])
  })

  it('treats stateId equal to the current status as no transition', async () => {
    respondWith(
      transitionsResponse(['31', DONE_STATE_ID, 'Done']),
      jsonResponse(200, issueNode()),
      jsonResponse(200, issueNode()),
    )

    await expect(provider.updateIssue(ISSUE_ID, { stateId: STATE_ID })).resolves.toEqual(
      mappedIssue,
    )
    expect(callLines().some((line) => line.startsWith('POST') || line.startsWith('PUT'))).toBe(
      false,
    )
  })

  it('throws (never null) for a missing issue', async () => {
    respondWith(issueNotFound(), issueNotFound(), issueNotFound())

    await expect(provider.updateIssue(ISSUE_ID, { title: 'x' })).rejects.toMatchObject({
      status: 404,
    })
    await expect(provider.updateIssue(ISSUE_ID, { stateId: STATE_ID })).rejects.toMatchObject({
      status: 404,
    })
    await expect(provider.updateIssue(ISSUE_ID, {})).rejects.toThrow(
      /issue 10042 does not exist or the account cannot see it/,
    )
  })

  it('throws when the transitions answer is malformed or the issue vanished mid-call', async () => {
    respondWith(
      jsonResponse(200, { transitions: 'x' }),
      transitionsResponse(['21', '10012', 'In Progress']),
      issueNotFound(),
    )

    await expect(provider.updateIssue(ISSUE_ID, { stateId: DONE_STATE_ID })).rejects.toThrow(
      /a list of transitions/,
    )
    await expect(provider.updateIssue(ISSUE_ID, { stateId: DONE_STATE_ID })).rejects.toThrow(
      /does not exist/,
    )
  })

  it.each([
    [{ teamId: TEAM_ID }, /owning project cannot be changed/],
    [{ title: '' }, /title must be a non-blank string/],
    [{ state: 'Done' }, /no field "state" — use stateId/],
    [{ issueType: 'Bug' }, /the issue type is not an input/],
  ])('rejects %j with a TypeError before any request', async (input, message) => {
    await expect(provider.updateIssue(ISSUE_ID, untyped(input))).rejects.toThrow(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects an id that cannot address an issue', async () => {
    await expect(provider.updateIssue('ENG', { title: 'x' })).rejects.toThrow(
      /must be addressed by its id .* or its key/,
    )
    await expect(provider.updateIssue('1/../../x', { title: 'x' })).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('deleteIssue', () => {
  useJiraTestEnv()

  it('DELETEs the issue without deleting sub-tasks implicitly', async () => {
    respondWith(emptyResponse())

    await expect(provider.deleteIssue('ENG-123')).resolves.toBeUndefined()

    expect(callAt(0).method).toBe('DELETE')
    expect(callAt(0).path).toBe(`${API}/issue/ENG-123`)
    expect(callAt(0).query.has('deleteSubtasks')).toBe(false)
  })

  it('resolves when the issue is already gone', async () => {
    respondWith(issueNotFound())

    await expect(provider.deleteIssue(ISSUE_ID)).resolves.toBeUndefined()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws when Jira refuses (an issue with sub-tasks)', async () => {
    respondWith(errorResponse(400, ['The issue has subtasks. Delete them first.']))

    await expect(provider.deleteIssue(ISSUE_ID)).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/subtasks/),
    })
  })

  it('rejects an id that cannot address an issue', async () => {
    await expect(provider.deleteIssue('')).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('listIssues', () => {
  useJiraTestEnv()

  it('POSTs a bounded JQL search, newest first, and maps the page', async () => {
    respondWith(jsonResponse(200, searchPage([issueNode()], 'token-2')))

    await expect(provider.listIssues()).resolves.toEqual({
      issues: [mappedIssue],
      nextCursor: 'token-2',
    })

    expect(callAt(0).method).toBe('POST')
    expect(callAt(0).path).toBe(`${API}/search/jql`)
    expect(callAt(0).body).toEqual({
      jql: 'project IS NOT EMPTY ORDER BY created DESC',
      maxResults: 50,
      fields: [...ISSUE_FIELDS],
    })
  })

  it('turns the filters into JQL and passes the cursor as nextPageToken', async () => {
    respondWith(jsonResponse(200, searchPage([])))

    await expect(
      provider.listIssues({
        teamId: TEAM_ID,
        projectId: EPIC_ID,
        assigneeId: ACCOUNT_ID,
        limit: 500,
        cursor: 'token-2',
      }),
    ).resolves.toEqual({ issues: [] })

    expect(callAt(0).body).toEqual({
      jql:
        `project = ${TEAM_ID} AND parent = ${EPIC_ID} AND assignee = "${ACCOUNT_ID}" ` +
        'ORDER BY created DESC',
      maxResults: 100,
      fields: [...ISSUE_FIELDS],
      nextPageToken: 'token-2',
    })
  })

  it('floors the limit and keeps at least 1', async () => {
    respondWith(jsonResponse(200, searchPage([])))

    await provider.listIssues({ limit: 1.9 })

    expect(callAt(0).body).toMatchObject({ maxResults: 1 })
  })

  it.each([
    [{ teamId: '10000 OR project = 1' }, /teamId must be a Jira project id/],
    [{ teamId: 'ENG' }, /teamId must be a Jira project id/],
    [{ projectId: '1) OR (1=1' }, /projectId must be an epic’s id/],
    [
      { assigneeId: 'x" OR assignee IS EMPTY OR assignee = "y' },
      /assigneeId must be an Atlassian account id/,
    ],
    [{ assigneeId: 'a b' }, /assigneeId must be an Atlassian account id/],
    [{ limit: 0 }, /limit must be a positive number/],
    [{ limit: '10' }, /limit must be a positive number/],
    [{ cursor: '' }, /cursor must be the previous page's nextCursor/],
    [{ cursor: 5 }, /cursor must be the previous page's nextCursor/],
    [{ startAt: 50 }, /no field "startAt" — use cursor/],
    [
      { jql: 'project = X' },
      /no field "jql" — allowed: teamId, projectId, assigneeId, limit, cursor/,
    ],
  ])(
    'rejects %j with a TypeError before any request (no raw JQL ever reaches Jira)',
    async (options, message) => {
      await expect(provider.listIssues(untyped(options))).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('rejects options that are not an object', async () => {
    await expect(provider.listIssues(untyped('project = X'))).rejects.toThrow(
      /options must be an object/,
    )
  })

  it('reads a page without isLast by its token, and throws on a malformed page', async () => {
    respondWith(
      jsonResponse(200, { issues: [], nextPageToken: 'n' }),
      jsonResponse(200, { issues: [] }),
      jsonResponse(200, { issues: [], isLast: false }),
      jsonResponse(200, { values: [] }),
    )

    await expect(provider.listIssues()).resolves.toEqual({ issues: [], nextCursor: 'n' })
    await expect(provider.listIssues()).resolves.toEqual({ issues: [] })
    await expect(provider.listIssues()).rejects.toThrow(/with a next-page token/)
    await expect(provider.listIssues()).rejects.toThrow(/a page of search results/)
  })

  it('surfaces Jira’s JQL errors', async () => {
    respondWith(errorResponse(400, ["The value 'x' does not exist for the field 'project'."]))

    await expect(provider.listIssues({ teamId: TEAM_ID })).rejects.toMatchObject({
      status: 400,
      errorMessages: ["The value 'x' does not exist for the field 'project'."],
    })
  })
})

describe('addComment', () => {
  useJiraTestEnv()

  it('POSTs the text as ADF and returns the stored body as text', async () => {
    respondWith(
      jsonResponse(201, {
        id: COMMENT_ID,
        body: textToAdf('Reproduced on Safari 19.\n\nAlso on iOS.'),
        created: '2026-12-17T10:00:00.000+0000',
      }),
    )

    await expect(
      provider.addComment('ENG-123', 'Reproduced on Safari 19.\r\n\r\nAlso on iOS.'),
    ).resolves.toEqual({ id: COMMENT_ID, body: 'Reproduced on Safari 19.\n\nAlso on iOS.' })

    expect(callAt(0).method).toBe('POST')
    expect(callAt(0).path).toBe(`${API}/issue/ENG-123/comment`)
    expect(callAt(0).body).toEqual({ body: textToAdf('Reproduced on Safari 19.\n\nAlso on iOS.') })
  })

  it('throws for a missing issue', async () => {
    respondWith(issueNotFound())

    await expect(provider.addComment(ISSUE_ID, 'x')).rejects.toMatchObject({ status: 404 })
  })

  it('rejects a blank body or a bad issue id before any request', async () => {
    await expect(provider.addComment(ISSUE_ID, '  \n ')).rejects.toThrow(
      /body must be a non-blank string/,
    )
    await expect(provider.addComment('ENG', 'x')).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws when the answer is not a comment', async () => {
    respondWith(jsonResponse(201, { body: adfDoc('x') }), jsonResponse(201, { id: COMMENT_ID }))

    await expect(provider.addComment(ISSUE_ID, 'x')).rejects.toThrow(
      /a comment with an id and body/,
    )
    await expect(provider.addComment(ISSUE_ID, 'x')).rejects.toThrow(
      /a comment with an id and body/,
    )
  })
})
