/**
 * Tests for listTeams and listProjects: cursor paging, limits and mapping.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { LIST_PROJECTS, LIST_TEAMS } from '../documents.js'
import { LinearApiError, provider } from '../index.js'
import {
  callAt,
  connection,
  dataResponse,
  mockFetch,
  PROJECT_ID,
  rejectionOf,
  respondWith,
  TEAM_ID,
  TEAM_ID_2,
  untyped,
  useLinearTestEnv,
} from './helpers.js'

const team1 = { id: TEAM_ID, key: 'ENG', name: 'Engineering' }
const team2 = { id: TEAM_ID_2, key: 'DES', name: 'Design' }

const projectNode = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: PROJECT_ID,
  name: 'Checkout revamp',
  description: 'Rebuild the checkout flow',
  url: 'https://linear.app/acme/project/checkout-revamp-abc',
  status: { name: 'In Progress' },
  ...overrides,
})

describe('listTeams', () => {
  useLinearTestEnv()

  it('reads one page of up to 250 teams and maps id, key and name', async () => {
    respondWith(dataResponse({ teams: connection([team1]) }))

    await expect(provider.listTeams()).resolves.toEqual([team1])

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(callAt(0).query).toBe(LIST_TEAMS)
    expect(callAt(0).variables).toEqual({ first: 250 })
  })

  it('follows endCursor until the last page', async () => {
    respondWith(
      dataResponse({ teams: connection([team1], 'cursor-1') }),
      dataResponse({ teams: connection([team2]) }),
    )

    await expect(provider.listTeams()).resolves.toEqual([team1, team2])

    expect(callAt(1).variables).toEqual({ first: 250, after: 'cursor-1' })
  })

  it('stops with an invalid-response error when a cursor repeats', async () => {
    respondWith(
      dataResponse({ teams: connection([team1], 'same') }),
      dataResponse({ teams: connection([team2], 'same') }),
    )

    const error = await rejectionOf(() => provider.listTeams())

    expect(error).toBeInstanceOf(LinearApiError)
    expect((error as Error).message).toMatch(/a new cursor on each page of teams$/)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('rejects hasNextPage without an endCursor', async () => {
    respondWith(
      dataResponse({
        teams: { nodes: [team1], pageInfo: { hasNextPage: true, endCursor: null } },
      }),
    )

    await expect(provider.listTeams()).rejects.toThrow(/next-page cursor/)
  })

  it('rejects a malformed connection or team node', async () => {
    respondWith(
      dataResponse({ teams: { nodes: 'x' } }),
      dataResponse({ teams: connection([{ id: TEAM_ID, name: 'No key' }]) }),
    )

    await expect(provider.listTeams()).rejects.toThrow(/a connection at teams$/)
    await expect(provider.listTeams()).rejects.toThrow(/a team with id, key and name/)
  })
})

describe('listProjects', () => {
  useLinearTestEnv()

  it('reads every project by default, mapping status.name to state', async () => {
    respondWith(
      dataResponse({ projects: connection([projectNode()], 'p-1') }),
      dataResponse({
        projects: connection([
          projectNode({ id: 'p2', name: 'Docs', description: '', url: null, status: null }),
        ]),
      }),
    )

    await expect(provider.listProjects()).resolves.toEqual([
      {
        id: PROJECT_ID,
        name: 'Checkout revamp',
        description: 'Rebuild the checkout flow',
        state: 'In Progress',
        url: 'https://linear.app/acme/project/checkout-revamp-abc',
      },
      { id: 'p2', name: 'Docs' },
    ])
    expect(callAt(0).query).toBe(LIST_PROJECTS)
    expect(callAt(0).variables).toEqual({ first: 250 })
    expect(callAt(1).variables).toEqual({ first: 250, after: 'p-1' })
  })

  it('asks for no more than limit and stops once it has them', async () => {
    respondWith(
      dataResponse({
        projects: connection(
          [projectNode(), projectNode({ id: 'p2' }), projectNode({ id: 'p3' })],
          'more',
        ),
      }),
    )

    const projects = await provider.listProjects({ limit: 2 })

    expect(projects.map((p) => p.id)).toEqual([PROJECT_ID, 'p2'])
    expect(callAt(0).variables).toEqual({ first: 2 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('pages across Linear’s 250 maximum for a larger limit', async () => {
    const many = Array.from({ length: 250 }, (_, i) => projectNode({ id: `p${i}` }))
    respondWith(
      dataResponse({ projects: connection(many, 'next') }),
      dataResponse({ projects: connection([projectNode({ id: 'last' })], 'more') }),
    )

    const projects = await provider.listProjects({ limit: 251 })

    expect(projects).toHaveLength(251)
    expect(callAt(0).variables).toEqual({ first: 250 })
    expect(callAt(1).variables).toEqual({ first: 1, after: 'next' })
  })

  it('floors a fractional limit and rejects a bad one before any request', async () => {
    respondWith(dataResponse({ projects: connection([]) }))
    await provider.listProjects({ limit: 3.7 })
    expect(callAt(0).variables).toEqual({ first: 3 })

    await expect(provider.listProjects({ limit: 0 })).rejects.toThrow(TypeError)
    await expect(provider.listProjects({ limit: Number.NaN })).rejects.toThrow(
      /limit must be a positive number/,
    )
    await expect(provider.listProjects(untyped({ first: 10 }))).rejects.toThrow(
      /no field "first" — use limit/,
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a project node without a name', async () => {
    respondWith(dataResponse({ projects: connection([{ id: PROJECT_ID }]) }))

    await expect(provider.listProjects()).rejects.toThrow(/a project with id and name/)
  })
})
