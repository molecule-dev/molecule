/**
 * Tests for listing teams (Jira projects) and projects (Jira epics).
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { JiraApiError, provider } from '../index.js'
import { EPIC_FIELDS } from '../mapping.js'
import { JIRA_MAX_PAGES, JIRA_PROJECT_PAGE_SIZE } from '../teams.js'
import {
  adfDoc,
  callAt,
  callLines,
  EPIC_ID,
  EPIC_TYPE_ID,
  jsonResponse,
  mockFetch,
  respondWith,
  searchPage,
  SITE,
  TASK_TYPE_ID,
  TEAM_ID,
  TEAM_ID_2,
  untyped,
  useJiraTestEnv,
} from './helpers.js'

const API = '/rest/api/3'

const project = (id: string, key: string, name: string): Record<string, unknown> => ({
  id,
  key,
  name,
  projectTypeKey: 'software',
})

const epic = (id: string, key: string, summary: string): Record<string, unknown> => ({
  id,
  key,
  fields: {
    summary,
    description: adfDoc(`${summary} details`),
    status: { id: '3', name: 'In Progress' },
  },
})

describe('listTeams', () => {
  useJiraTestEnv()

  it('pages through every project by startAt, ordered by key', async () => {
    respondWith(
      jsonResponse(200, {
        startAt: 0,
        maxResults: 1,
        total: 2,
        isLast: false,
        values: [project(TEAM_ID, 'ENG', 'Engineering')],
      }),
      jsonResponse(200, {
        startAt: 1,
        maxResults: 1,
        total: 2,
        isLast: true,
        values: [project(TEAM_ID_2, 'OPS', 'Operations')],
      }),
    )

    await expect(provider.listTeams()).resolves.toEqual([
      { id: TEAM_ID, key: 'ENG', name: 'Engineering' },
      { id: TEAM_ID_2, key: 'OPS', name: 'Operations' },
    ])

    expect(JIRA_PROJECT_PAGE_SIZE).toBe(100)
    expect(callAt(0).path).toBe(`${API}/project/search`)
    expect(Object.fromEntries(callAt(0).query)).toEqual({
      startAt: '0',
      maxResults: '100',
      orderBy: 'key',
    })
    expect(callAt(1).query.get('startAt')).toBe('1')
  })

  it('stops on an empty page or when total is reached, even without isLast', async () => {
    respondWith(
      jsonResponse(200, { values: [project(TEAM_ID, 'ENG', 'Engineering')], total: 1 }),
      jsonResponse(200, { values: [project(TEAM_ID, 'ENG', 'Engineering')] }),
      jsonResponse(200, { values: [] }),
    )

    await expect(provider.listTeams()).resolves.toHaveLength(1)
    await expect(provider.listTeams()).resolves.toHaveLength(1)
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('gives up after the page bound instead of looping forever', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, { isLast: false, values: [project(TEAM_ID, 'ENG', 'Engineering')] }),
    )

    await expect(provider.listTeams()).rejects.toThrow(
      new RegExp(`a project list that ends within ${JIRA_MAX_PAGES} pages`),
    )
    expect(mockFetch).toHaveBeenCalledTimes(JIRA_MAX_PAGES)
  })

  it('throws for a malformed page or project', async () => {
    respondWith(
      jsonResponse(200, { values: 'x' }),
      jsonResponse(200, { values: [{ id: TEAM_ID, name: 'No key' }], isLast: true }),
    )

    await expect(provider.listTeams()).rejects.toThrow(/a page of projects/)
    await expect(provider.listTeams()).rejects.toBeInstanceOf(JiraApiError)
  })
})

describe('listProjects', () => {
  useJiraTestEnv()

  it('finds the epic-level issue types, then searches their issues newest first', async () => {
    respondWith(
      jsonResponse(200, [
        { id: TASK_TYPE_ID, name: 'Task', hierarchyLevel: 0 },
        { id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1 },
        { id: '10200', name: 'Initiative', hierarchyLevel: 2 },
        { id: '10300', name: 'Feature', hierarchyLevel: 1 },
        { id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1 },
        { id: 'bad', name: 'Weird', hierarchyLevel: 1 },
        null,
      ]),
      jsonResponse(200, searchPage([epic(EPIC_ID, 'ENG-1', 'Checkout revamp')])),
    )

    await expect(provider.listProjects()).resolves.toEqual([
      {
        id: EPIC_ID,
        name: 'Checkout revamp',
        description: 'Checkout revamp details',
        state: 'In Progress',
        url: `${SITE}/browse/ENG-1`,
      },
    ])

    expect(callLines()).toEqual([`GET ${API}/issuetype`, `POST ${API}/search/jql`])
    expect(callAt(1).body).toEqual({
      jql: `issuetype in (${EPIC_TYPE_ID}, 10300) ORDER BY created DESC`,
      maxResults: 100,
      fields: [...EPIC_FIELDS],
    })
  })

  it('returns no projects when the site has no epic-level issue type', async () => {
    respondWith(jsonResponse(200, [{ id: TASK_TYPE_ID, name: 'Task', hierarchyLevel: 0 }]))

    await expect(provider.listProjects()).resolves.toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('follows nextPageToken until the end', async () => {
    respondWith(
      jsonResponse(200, [{ id: EPIC_TYPE_ID, hierarchyLevel: 1 }]),
      jsonResponse(200, searchPage([epic('1', 'ENG-1', 'A')], 'p2')),
      jsonResponse(200, searchPage([epic('2', 'ENG-2', 'B')])),
    )

    const projects = await provider.listProjects()

    expect(projects.map((p) => p.id)).toEqual(['1', '2'])
    expect(callAt(2).body).toMatchObject({ nextPageToken: 'p2' })
  })

  it('stops at limit, asking only for what remains', async () => {
    respondWith(
      jsonResponse(200, [{ id: EPIC_TYPE_ID, hierarchyLevel: 1 }]),
      jsonResponse(200, searchPage([epic('1', 'ENG-1', 'A'), epic('2', 'ENG-2', 'B')], 'p2')),
    )

    const projects = await provider.listProjects({ limit: 2 })

    expect(projects.map((p) => p.id)).toEqual(['1', '2'])
    expect(callAt(1).body).toMatchObject({ maxResults: 2 })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('trims a page longer than asked for', async () => {
    respondWith(
      jsonResponse(200, [{ id: EPIC_TYPE_ID, hierarchyLevel: 1 }]),
      jsonResponse(200, searchPage([epic('1', 'ENG-1', 'A'), epic('2', 'ENG-2', 'B')])),
    )

    await expect(provider.listProjects({ limit: 1 })).resolves.toHaveLength(1)
  })

  it('throws when a token repeats, so a misbehaving server cannot loop it', async () => {
    respondWith(
      jsonResponse(200, [{ id: EPIC_TYPE_ID, hierarchyLevel: 1 }]),
      jsonResponse(200, searchPage([epic('1', 'ENG-1', 'A')], 'same')),
      jsonResponse(200, searchPage([epic('2', 'ENG-2', 'B')], 'same')),
    )

    await expect(provider.listProjects()).rejects.toThrow(/a new token on each page of epics/)
  })

  it('gives up after the page bound when every token is new', async () => {
    let page = 0
    mockFetch.mockImplementation(async () => {
      page += 1
      return page === 1
        ? jsonResponse(200, [{ id: EPIC_TYPE_ID, hierarchyLevel: 1 }])
        : jsonResponse(200, searchPage([], `t${page}`))
    })

    await expect(provider.listProjects()).rejects.toThrow(
      new RegExp(`an epic list that ends within ${JIRA_MAX_PAGES} pages`),
    )
    expect(mockFetch).toHaveBeenCalledTimes(JIRA_MAX_PAGES + 1)
  })

  it('throws for a malformed issue type list', async () => {
    respondWith(jsonResponse(200, { values: [] }))

    await expect(provider.listProjects()).rejects.toThrow(/a list of issue types/)
  })

  it.each([
    [{ limit: 0 }, /limit must be a positive number/],
    [{ first: 10 }, /no field "first" — use limit/],
    ['all', /options must be an object/],
  ])('rejects %j before any request', async (options, message) => {
    await expect(provider.listProjects(untyped(options))).rejects.toThrow(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
