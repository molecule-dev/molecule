/**
 * Tests for the provider object, its bonding into the real
 * `@molecule/api-project-management` core, the secrets it registers and the
 * package's export surface.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  createIssue,
  getIssue,
  listTeams,
  requireProvider,
  setProvider,
} from '@molecule/api-project-management'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as linear from '../index.js'
import { provider } from '../index.js'
import {
  callAt,
  connection,
  dataResponse,
  errorsResponse,
  ISSUE_ID,
  issueNode,
  mappedIssue,
  notFoundError,
  respondWith,
  TEAM_ID,
  useLinearTestEnv,
} from './helpers.js'

describe('Linear provider', () => {
  useLinearTestEnv()

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it("is named 'linear' and implements every ProjectManagementProvider method", () => {
    expect(provider.name).toBe('linear')
    for (const method of [
      'listTeams',
      'listProjects',
      'createIssue',
      'getIssue',
      'updateIssue',
      'deleteIssue',
      'listIssues',
      'addComment',
    ] as const) {
      expect(typeof provider[method], method).toBe('function')
    }
  })

  it('serves the core convenience functions once bonded', async () => {
    setProvider(provider)
    respondWith(
      dataResponse({ teams: connection([{ id: TEAM_ID, key: 'ENG', name: 'Engineering' }]) }),
      dataResponse({ issueCreate: { success: true, issue: issueNode() } }),
      errorsResponse(200, [notFoundError('issue')]),
    )

    const [team] = await listTeams()
    const issue = await createIssue({ teamId: team?.id ?? '', title: 'Bug' })
    const missing = await getIssue(ISSUE_ID)

    expect(requireProvider()).toBe(provider)
    expect(team).toEqual({ id: TEAM_ID, key: 'ENG', name: 'Engineering' })
    expect(issue).toEqual(mappedIssue)
    expect(missing).toBeNull()
    expect(callAt(1).variables).toEqual({ input: { teamId: TEAM_ID, title: 'Bug' } })
  })

  it('registers its three secrets, only LINEAR_API_KEY required', () => {
    expect(getSecretDefinition('LINEAR_API_KEY')).toMatchObject({ required: true })
    expect(getSecretDefinition('LINEAR_WEBHOOK_SECRET')).toMatchObject({ required: false })
    expect(getSecretDefinition('LINEAR_BASE_URL')).toMatchObject({ required: false })
    expect(linear.projectManagementLinearSecretDefinitions.map((d) => d.key)).toEqual([
      'LINEAR_API_KEY',
      'LINEAR_WEBHOOK_SECRET',
      'LINEAR_BASE_URL',
    ])
  })
})

describe('@molecule/api-project-management-linear barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(linear).sort()).toEqual([
      'LINEAR_DEFAULT_BASE_URL',
      'LINEAR_DEFAULT_ISSUE_PAGE_SIZE',
      'LINEAR_MAX_ISSUE_PAGE_SIZE',
      'LINEAR_SIGNATURE_HEADER',
      'LINEAR_TIMEOUT_MS',
      'LINEAR_WEBHOOK_TIMESTAMP_FIELD',
      'LINEAR_WEBHOOK_TOLERANCE_MS',
      'LinearApiError',
      'linearRequest',
      'projectManagementLinearSecretDefinitions',
      'provider',
      'verifyWebhookSignature',
    ])
  })
})
