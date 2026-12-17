/**
 * Tests for the project management bond accessors, against the real
 * `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as pm from '../index.js'
import {
  addComment,
  BOND_TYPE,
  createIssue,
  deleteIssue,
  getIssue,
  getProvider,
  hasProvider,
  listIssues,
  listProjects,
  listTeams,
  requireProvider,
  setProvider,
  updateIssue,
} from '../provider.js'
import type {
  CreateIssueInput,
  ListIssuesOptions,
  PmIssue,
  PmProject,
  PmTeam,
  ProjectManagementProvider,
  UpdateIssueInput,
} from '../types.js'

const TEAM_ID = '7d4f1a8e-1b2c-4d3e-8f90-a1b2c3d4e5f6'

const team: PmTeam = { id: TEAM_ID, key: 'ENG', name: 'Engineering' }

const project: PmProject = {
  id: '0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9',
  name: 'Checkout revamp',
  state: 'In Progress',
}

const issue: PmIssue = {
  id: '5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9',
  identifier: 'ENG-123',
  title: 'Checkout button does nothing on Safari',
  priority: 2,
  state: 'Todo',
  teamId: TEAM_ID,
  labels: ['Bug'],
}

const comment = { id: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f', body: 'Reproduced.' }

const createMockProvider = (
  overrides: Partial<ProjectManagementProvider> = {},
): ProjectManagementProvider => ({
  name: 'mock',
  listTeams: vi.fn<ProjectManagementProvider['listTeams']>().mockResolvedValue([team]),
  listProjects: vi.fn<ProjectManagementProvider['listProjects']>().mockResolvedValue([project]),
  createIssue: vi.fn<ProjectManagementProvider['createIssue']>().mockResolvedValue(issue),
  getIssue: vi.fn<ProjectManagementProvider['getIssue']>().mockResolvedValue(issue),
  updateIssue: vi.fn<ProjectManagementProvider['updateIssue']>().mockResolvedValue(issue),
  deleteIssue: vi.fn<ProjectManagementProvider['deleteIssue']>().mockResolvedValue(undefined),
  listIssues: vi
    .fn<ProjectManagementProvider['listIssues']>()
    .mockResolvedValue({ issues: [issue], nextCursor: 'cursor-2' }),
  addComment: vi.fn<ProjectManagementProvider['addComment']>().mockResolvedValue(comment),
  ...overrides,
})

describe('@molecule/api-project-management provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'project-management' bond type", () => {
    expect(BOND_TYPE).toBe('project-management')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the project-management bond', () => {
      expect(() => requireProvider()).toThrow(/project-management/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(listTeams()).rejects.toThrow(/project-management/)
      await expect(listProjects()).rejects.toThrow(/project-management/)
      await expect(createIssue({ teamId: TEAM_ID, title: 'x' })).rejects.toThrow(
        /project-management/,
      )
      await expect(getIssue(issue.id)).rejects.toThrow(/project-management/)
      await expect(updateIssue(issue.id, { title: 'y' })).rejects.toThrow(/project-management/)
      await expect(deleteIssue(issue.id)).rejects.toThrow(/project-management/)
      await expect(listIssues()).rejects.toThrow(/project-management/)
      await expect(addComment(issue.id, 'hi')).rejects.toThrow(/project-management/)
    })

    it('validateBonds reports the missing project-management bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*project-management/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('listTeams returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(listTeams()).resolves.toEqual([team])
      expect(provider.listTeams).toHaveBeenCalledTimes(1)
      expect(provider.listTeams).toHaveBeenCalledWith()
    })

    it('listProjects passes the options unchanged, including none', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(listProjects({ limit: 10 })).resolves.toEqual([project])
      await listProjects()
      expect(provider.listProjects).toHaveBeenNthCalledWith(1, { limit: 10 })
      expect(provider.listProjects).toHaveBeenNthCalledWith(2, undefined)
    })

    it('createIssue passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: CreateIssueInput = {
        teamId: TEAM_ID,
        title: 'Checkout button does nothing on Safari',
        description: 'Steps…',
        priority: 2,
        labelIds: ['a0b1c2d3-e4f5-4a6b-8c7d-e8f9a0b1c2d3'],
      }

      await expect(createIssue(input)).resolves.toBe(issue)
      expect(provider.createIssue).toHaveBeenCalledTimes(1)
      expect(provider.createIssue).toHaveBeenCalledWith(input)
    })

    it('getIssue passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getIssue(issue.id)).resolves.toBe(issue)
      expect(provider.getIssue).toHaveBeenCalledWith(issue.id)
    })

    it('getIssue resolves null for a missing issue', async () => {
      setProvider(
        createMockProvider({
          getIssue: vi.fn<ProjectManagementProvider['getIssue']>().mockResolvedValue(null),
        }),
      )

      await expect(getIssue('ENG-999')).resolves.toBeNull()
    })

    it('updateIssue passes the id and input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: UpdateIssueInput = { priority: 1, labelIds: [] }

      await expect(updateIssue(issue.id, input)).resolves.toBe(issue)
      expect(provider.updateIssue).toHaveBeenCalledWith(issue.id, { priority: 1, labelIds: [] })
    })

    it('deleteIssue passes the id and resolves undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(deleteIssue(issue.id)).resolves.toBeUndefined()
      expect(provider.deleteIssue).toHaveBeenCalledWith(issue.id)
    })

    it('listIssues passes the options unchanged and returns the page', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const options: ListIssuesOptions = { teamId: TEAM_ID, limit: 25, cursor: 'cursor-1' }

      await expect(listIssues(options)).resolves.toEqual({
        issues: [issue],
        nextCursor: 'cursor-2',
      })
      await listIssues()
      expect(provider.listIssues).toHaveBeenNthCalledWith(1, options)
      expect(provider.listIssues).toHaveBeenNthCalledWith(2, undefined)
    })

    it('addComment passes the issue id and body and returns the comment', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(addComment(issue.id, 'Reproduced.')).resolves.toEqual(comment)
      expect(provider.addComment).toHaveBeenCalledWith(issue.id, 'Reproduced.')
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('tracker unreachable')
      setProvider(
        createMockProvider({
          createIssue: vi.fn<ProjectManagementProvider['createIssue']>().mockRejectedValue(outage),
          deleteIssue: vi.fn<ProjectManagementProvider['deleteIssue']>().mockRejectedValue(outage),
        }),
      )

      await expect(createIssue({ teamId: TEAM_ID, title: 'x' })).rejects.toBe(outage)
      await expect(deleteIssue(issue.id)).rejects.toBe(outage)
    })

    it('each delegate calls the provider bonded at call time, not at import time', async () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      await listTeams()
      setProvider(second)
      await listTeams()

      expect(first.listTeams).toHaveBeenCalledTimes(1)
      expect(second.listTeams).toHaveBeenCalledTimes(1)
    })
  })
})

describe('@molecule/api-project-management barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(pm).sort()).toEqual([
      'BOND_TYPE',
      'addComment',
      'createIssue',
      'deleteIssue',
      'getIssue',
      'getProvider',
      'hasProvider',
      'listIssues',
      'listProjects',
      'listTeams',
      'requireProvider',
      'setProvider',
      'updateIssue',
    ])
  })
})
