/**
 * Tests for the issue and comment operations: variables sent, mapping,
 * input checks, not-found handling and mutation failures.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  ADD_COMMENT,
  CREATE_ISSUE,
  DELETE_ISSUE,
  GET_ISSUE,
  LIST_ISSUES,
  UPDATE_ISSUE,
} from '../documents.js'
import { LinearApiError, provider } from '../index.js'
import {
  callAt,
  COMMENT_ID,
  connection,
  dataResponse,
  errorsResponse,
  gqlError,
  ISSUE_ID,
  issueNode,
  LABEL_ID,
  mappedIssue,
  mockFetch,
  notFoundError,
  PROJECT_ID,
  rejectionOf,
  respondWith,
  STATE_ID,
  TEAM_ID,
  untyped,
  useLinearTestEnv,
  USER_ID,
} from './helpers.js'

describe('createIssue', () => {
  useLinearTestEnv()

  it('sends every field as IssueCreateInput variables and maps the created issue', async () => {
    respondWith(dataResponse({ issueCreate: { success: true, issue: issueNode() } }))

    await expect(
      provider.createIssue({
        teamId: TEAM_ID,
        title: 'Checkout button does nothing on Safari',
        description: 'Steps to reproduce',
        priority: 2,
        stateId: STATE_ID,
        projectId: PROJECT_ID,
        assigneeId: USER_ID,
        labelIds: [LABEL_ID],
      }),
    ).resolves.toEqual(mappedIssue)

    expect(callAt(0).query).toBe(CREATE_ISSUE)
    expect(callAt(0).variables).toEqual({
      input: {
        teamId: TEAM_ID,
        title: 'Checkout button does nothing on Safari',
        description: 'Steps to reproduce',
        priority: 2,
        stateId: STATE_ID,
        projectId: PROJECT_ID,
        assigneeId: USER_ID,
        labelIds: [LABEL_ID],
      },
    })
  })

  it('leaves out absent and undefined fields', async () => {
    respondWith(dataResponse({ issueCreate: { success: true, issue: issueNode() } }))

    await provider.createIssue({ teamId: TEAM_ID, title: 'Bug', description: undefined })

    expect(callAt(0).variables).toEqual({ input: { teamId: TEAM_ID, title: 'Bug' } })
  })

  it('maps an issue with no description, project, assignee or labels', async () => {
    respondWith(
      dataResponse({
        issueCreate: {
          success: true,
          issue: issueNode({
            description: null,
            project: null,
            assignee: null,
            labels: { nodes: [] },
            priority: 0,
          }),
        },
      }),
    )

    const issue = await provider.createIssue({ teamId: TEAM_ID, title: 'Bug' })

    expect(issue).toEqual({
      id: ISSUE_ID,
      identifier: 'ENG-123',
      title: 'Checkout button does nothing on Safari',
      priority: 0,
      state: 'Todo',
      stateId: STATE_ID,
      teamId: TEAM_ID,
      labels: [],
      url: mappedIssue.url,
      createdAt: mappedIssue.createdAt,
      updatedAt: mappedIssue.updatedAt,
    })
  })

  it.each([
    [{ teamId: 'ENG', title: 'Bug' }, /teamId must be a team id .*not the team key.*got "ENG"/],
    [{ teamId: 'Engineering', title: 'Bug' }, /teamId must be a team id/],
    [{ title: 'Bug' }, /teamId must be a team id.*got undefined/],
    [{ teamId: TEAM_ID, title: '   ' }, /title must be a non-blank string/],
    [{ teamId: TEAM_ID }, /title must be a non-blank string/],
    [
      { teamId: TEAM_ID, title: 'Bug', stateId: 'Done' },
      /stateId must be a workflow state id.*not a state name/,
    ],
    [
      { teamId: TEAM_ID, title: 'Bug', assigneeId: 'ada@example.com' },
      /assigneeId must be a Linear user id — not an email/,
    ],
    [
      { teamId: TEAM_ID, title: 'Bug', projectId: 'Checkout revamp' },
      /projectId must be a project id/,
    ],
    [
      { teamId: TEAM_ID, title: 'Bug', labelIds: ['Bug'] },
      /labelIds must be label ids — not label names/,
    ],
    [{ teamId: TEAM_ID, title: 'Bug', labelIds: LABEL_ID }, /labelIds must be an array/],
    [{ teamId: TEAM_ID, title: 'Bug', priority: 5 }, /priority must be an integer 0–4/],
    [{ teamId: TEAM_ID, title: 'Bug', priority: 1.5 }, /priority must be an integer 0–4/],
    [{ teamId: TEAM_ID, title: 'Bug', priority: 'high' }, /priority must be an integer 0–4/],
    [{ teamId: TEAM_ID, title: 'Bug', description: 42 }, /description must be a Markdown string/],
    [{ teamId: TEAM_ID, title: 'Bug', labels: ['Bug'] }, /no field "labels" — use labelIds/],
    [{ teamId: TEAM_ID, title: 'Bug', state: 'Done' }, /no field "state" — use stateId/],
    [{ teamId: TEAM_ID, title: 'Bug', assignee: USER_ID }, /no field "assignee" — use assigneeId/],
    [
      { teamId: TEAM_ID, title: 'Bug', dueDate: '2027-01-01' },
      /no field "dueDate" — allowed: teamId, title/,
    ],
    [null, /input must be an object/],
  ])('rejects %j before any request', async (input, message) => {
    const error = await rejectionOf(() => provider.createIssue(untyped(input)))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws LinearMutationUnsuccessful when Linear answers success: false', async () => {
    respondWith(dataResponse({ issueCreate: { success: false, issue: null } }))

    const error = await rejectionOf(() => provider.createIssue({ teamId: TEAM_ID, title: 'Bug' }))

    expect(error).toBeInstanceOf(LinearApiError)
    expect((error as Error).message).toBe('Linear createIssue reported success: false')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'project-management-linear',
      operation: 'createIssue',
      error: { name: 'LinearMutationUnsuccessful' },
    })
  })

  it('throws an invalid-response error for a payload without an issue or success flag', async () => {
    respondWith(
      dataResponse({ issueCreate: { success: true, issue: null } }),
      dataResponse({ issueCreate: { issue: issueNode() } }),
      dataResponse({ issueCreate: { success: true, issue: issueNode({ identifier: null }) } }),
      dataResponse({
        issueCreate: { success: true, issue: issueNode({ labels: { nodes: [{ id: 'x' }] } }) },
      }),
      dataResponse({ issueCreate: { success: true, issue: issueNode({ labels: null }) } }),
    )

    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'a' })).rejects.toThrow(
      /returned data that is not an issue at issueCreate$/,
    )
    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'a' })).rejects.toThrow(
      /payload with a success flag/,
    )
    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'a' })).rejects.toThrow(
      /id, identifier and title/,
    )
    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'a' })).rejects.toThrow(
      /issue label with a name/,
    )
    await expect(provider.createIssue({ teamId: TEAM_ID, title: 'a' })).rejects.toThrow(
      /a labels connection/,
    )
  })

  it("surfaces Linear's rejection of the input as LinearApiError", async () => {
    respondWith(
      errorsResponse(200, [
        gqlError(
          'Argument Validation Error',
          {
            code: 'INPUT_ERROR',
            type: 'invalid input',
            userPresentableMessage: 'The state does not belong to the team.',
          },
          ['issueCreate'],
        ),
      ]),
    )

    const error = await rejectionOf(() =>
      provider.createIssue({ teamId: TEAM_ID, title: 'Bug', stateId: STATE_ID }),
    )

    expect(error).toMatchObject({ code: 'INPUT_ERROR', operation: 'createIssue' })
    expect((error as Error).message).toMatch(/The state does not belong to the team/)
  })
})

describe('getIssue', () => {
  useLinearTestEnv()

  it('reads an issue by UUID', async () => {
    respondWith(dataResponse({ issue: issueNode() }))

    await expect(provider.getIssue(ISSUE_ID)).resolves.toEqual(mappedIssue)
    expect(callAt(0).query).toBe(GET_ISSUE)
    expect(callAt(0).variables).toEqual({ id: ISSUE_ID })
  })

  it('reads an issue by its identifier', async () => {
    respondWith(dataResponse({ issue: issueNode() }))

    await expect(provider.getIssue('ENG-123')).resolves.toMatchObject({ id: ISSUE_ID })
    expect(callAt(0).variables).toEqual({ id: 'ENG-123' })
  })

  it("resolves null for Linear's entity-not-found answer", async () => {
    respondWith(errorsResponse(200, [notFoundError('issue')]))

    await expect(provider.getIssue(ISSUE_ID)).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves null without a request for a value that cannot be an issue id', async () => {
    await expect(provider.getIssue('')).resolves.toBeNull()
    await expect(provider.getIssue('Checkout button')).resolves.toBeNull()
    await expect(provider.getIssue('ada@example.com')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws a TypeError for a non-string id', async () => {
    await expect(provider.getIssue(untyped(123))).rejects.toThrow(TypeError)
    await expect(provider.getIssue(untyped({ id: ISSUE_ID }))).rejects.toThrow(
      /id must be a string/,
    )
  })

  it('throws (never resolves null) when Linear fails for any other reason', async () => {
    respondWith(
      errorsResponse(401, [gqlError('Authentication required', { code: 'AUTHENTICATION_ERROR' })]),
    )

    await expect(provider.getIssue(ISSUE_ID)).rejects.toBeInstanceOf(LinearApiError)
  })

  it('throws an invalid-response error when data has no issue', async () => {
    respondWith(dataResponse({ issue: null }))

    await expect(provider.getIssue(ISSUE_ID)).rejects.toThrow(/returned data that is not an issue/)
  })
})

describe('updateIssue', () => {
  useLinearTestEnv()

  it('sends only the fields present as IssueUpdateInput', async () => {
    respondWith(dataResponse({ issueUpdate: { success: true, issue: issueNode({ priority: 1 }) } }))

    const issue = await provider.updateIssue(ISSUE_ID, { priority: 1, labelIds: [] })

    expect(issue.priority).toBe(1)
    expect(callAt(0).query).toBe(UPDATE_ISSUE)
    expect(callAt(0).variables).toEqual({ id: ISSUE_ID, input: { priority: 1, labelIds: [] } })
  })

  it('accepts an identifier and an empty description (which clears it)', async () => {
    respondWith(dataResponse({ issueUpdate: { success: true, issue: issueNode() } }))

    await provider.updateIssue('ENG-123', { description: '' })

    expect(callAt(0).variables).toEqual({ id: 'ENG-123', input: { description: '' } })
  })

  it.each([
    [{ teamId: TEAM_ID }, /no field "teamId" — the owning team cannot be changed/],
    [{ title: '' }, /title must be a non-blank string/],
    [{ status: 'Done' }, /no field "status" — use stateId/],
    [{ assigneeId: null }, /assigneeId must be a Linear user id/],
    [{ labelIds: ['Bug'] }, /labelIds must be label ids/],
    ['title', /input must be an object/],
  ])('rejects %j before any request', async (input, message) => {
    const error = await rejectionOf(() => provider.updateIssue(ISSUE_ID, untyped(input)))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects an id that cannot address an issue before any request', async () => {
    await expect(provider.updateIssue('Checkout button', { priority: 1 })).rejects.toThrow(
      /issue must be addressed by its id .* or its identifier/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws LinearApiError for a missing issue', async () => {
    respondWith(errorsResponse(200, [notFoundError('issueUpdate')]))

    await expect(provider.updateIssue(ISSUE_ID, { priority: 1 })).rejects.toBeInstanceOf(
      LinearApiError,
    )
  })

  it('throws LinearMutationUnsuccessful for success: false', async () => {
    respondWith(dataResponse({ issueUpdate: { success: false, issue: null } }))

    await expect(provider.updateIssue(ISSUE_ID, { priority: 1 })).rejects.toThrow(
      /updateIssue reported success: false/,
    )
  })
})

describe('deleteIssue', () => {
  useLinearTestEnv()

  it('moves the issue to the trash', async () => {
    respondWith(dataResponse({ issueDelete: { success: true } }))

    await expect(provider.deleteIssue(ISSUE_ID)).resolves.toBeUndefined()
    expect(callAt(0).query).toBe(DELETE_ISSUE)
    expect(callAt(0).query).not.toContain('permanentlyDelete')
    expect(callAt(0).variables).toEqual({ id: ISSUE_ID })
  })

  it('resolves when the issue is already gone', async () => {
    respondWith(errorsResponse(200, [notFoundError('issueDelete')]))

    await expect(provider.deleteIssue('ENG-9')).resolves.toBeUndefined()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws when Linear refuses or answers success: false', async () => {
    respondWith(
      errorsResponse(200, [gqlError('Forbidden', { code: 'FORBIDDEN', type: 'forbidden' })]),
      dataResponse({ issueDelete: { success: false } }),
    )

    await expect(provider.deleteIssue(ISSUE_ID)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(provider.deleteIssue(ISSUE_ID)).rejects.toThrow(/reported success: false/)
  })

  it('rejects an id that cannot address an issue before any request', async () => {
    await expect(provider.deleteIssue(untyped(undefined))).rejects.toThrow(TypeError)
    await expect(provider.deleteIssue('ENG')).rejects.toThrow(/identifier such as "ENG-123"/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('listIssues', () => {
  useLinearTestEnv()

  it('reads the first 50 unfiltered issues by default', async () => {
    respondWith(dataResponse({ issues: connection([issueNode()]) }))

    await expect(provider.listIssues()).resolves.toEqual({ issues: [mappedIssue] })
    expect(callAt(0).query).toBe(LIST_ISSUES)
    expect(callAt(0).variables).toEqual({ first: 50 })
  })

  it('sends team, project and assignee as an IssueFilter and returns the next cursor', async () => {
    respondWith(dataResponse({ issues: connection([issueNode()], 'cursor-2') }))

    const page = await provider.listIssues({
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      assigneeId: USER_ID,
      limit: 10,
      cursor: 'cursor-1',
    })

    expect(page).toEqual({ issues: [mappedIssue], nextCursor: 'cursor-2' })
    expect(callAt(0).variables).toEqual({
      first: 10,
      after: 'cursor-1',
      filter: {
        team: { id: { eq: TEAM_ID } },
        project: { id: { eq: PROJECT_ID } },
        assignee: { id: { eq: USER_ID } },
      },
    })
  })

  it('clamps limit to 100 so a page stays inside the complexity limit', async () => {
    respondWith(dataResponse({ issues: connection([]) }))

    await provider.listIssues({ limit: 1000 })

    expect(callAt(0).variables).toEqual({ first: 100 })
  })

  it.each([
    [{ teamId: 'ENG' }, /teamId must be a team id/],
    [{ assigneeId: 'ada@example.com' }, /assigneeId must be a Linear user id/],
    [{ limit: -1 }, /limit must be a positive number/],
    [{ cursor: '' }, /cursor must be the previous page's nextCursor/],
    [{ page: 2 }, /no field "page" — use cursor \(the previous page’s nextCursor\)/],
    [{ first: 10 }, /no field "first" — use limit$/],
    // listIssues has no state filter: the hint lists what it accepts, never a stateId it lacks.
    [
      { state: 'Todo' },
      /no field "state" — allowed: teamId, projectId, assigneeId, limit, cursor$/,
    ],
    [{ labels: ['Bug'] }, /no field "labels" — allowed: /],
  ])('rejects %j before any request', async (options, message) => {
    const error = await rejectionOf(() => provider.listIssues(untyped(options)))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a malformed issue node in the page', async () => {
    respondWith(dataResponse({ issues: connection([{ id: ISSUE_ID }]) }))

    await expect(provider.listIssues()).rejects.toThrow(/id, identifier and title/)
  })
})

describe('addComment', () => {
  useLinearTestEnv()

  it('creates the comment and returns its id and body', async () => {
    respondWith(
      dataResponse({
        commentCreate: { success: true, comment: { id: COMMENT_ID, body: 'Reproduced.' } },
      }),
    )

    await expect(provider.addComment('ENG-123', 'Reproduced.')).resolves.toEqual({
      id: COMMENT_ID,
      body: 'Reproduced.',
    })
    expect(callAt(0).query).toBe(ADD_COMMENT)
    expect(callAt(0).variables).toEqual({ input: { issueId: 'ENG-123', body: 'Reproduced.' } })
  })

  it('rejects a blank body or a bad issue id before any request', async () => {
    await expect(provider.addComment(ISSUE_ID, '  ')).rejects.toThrow(/body must be a non-blank/)
    await expect(provider.addComment('nope', 'hi')).rejects.toThrow(/issue must be addressed/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws for a missing issue, success: false, or a comment without an id', async () => {
    respondWith(
      errorsResponse(200, [notFoundError('commentCreate')]),
      dataResponse({ commentCreate: { success: false, comment: null } }),
      dataResponse({ commentCreate: { success: true, comment: { body: 'x' } } }),
    )

    await expect(provider.addComment(ISSUE_ID, 'hi')).rejects.toBeInstanceOf(LinearApiError)
    await expect(provider.addComment(ISSUE_ID, 'hi')).rejects.toThrow(/reported success: false/)
    await expect(provider.addComment(ISSUE_ID, 'hi')).rejects.toThrow(
      /a comment with an id and body/,
    )
  })
})
