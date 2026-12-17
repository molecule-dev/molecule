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
  listIssues,
  listTeams,
  requireProvider,
  setProvider,
} from '@molecule/api-project-management'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as jira from '../index.js'
import { provider } from '../index.js'
import {
  ISSUE_ID,
  issueNode,
  issueNotFound,
  jsonResponse,
  mappedIssue,
  projectNode,
  respondWith,
  searchPage,
  TEAM_ID,
  useJiraTestEnv,
} from './helpers.js'

describe('Jira provider', () => {
  useJiraTestEnv()

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it("is named 'jira' and implements every ProjectManagementProvider method", () => {
    expect(provider.name).toBe('jira')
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
      expect(typeof provider[method]).toBe('function')
    }
  })

  it('works through the core convenience functions once bonded', async () => {
    setProvider(provider)
    expect(requireProvider()).toBe(provider)

    respondWith(
      jsonResponse(200, {
        values: [{ id: TEAM_ID, key: 'ENG', name: 'Engineering' }],
        isLast: true,
      }),
      jsonResponse(200, projectNode()),
      jsonResponse(201, { id: ISSUE_ID, key: 'ENG-123' }),
      jsonResponse(200, issueNode()),
      issueNotFound(),
      jsonResponse(200, searchPage([issueNode()])),
    )

    const [team] = await listTeams()
    expect(team).toEqual({ id: TEAM_ID, key: 'ENG', name: 'Engineering' })
    await expect(createIssue({ teamId: TEAM_ID, title: 'Bug' })).resolves.toEqual(mappedIssue)
    await expect(getIssue('ENG-404')).resolves.toBeNull()
    await expect(listIssues({ teamId: TEAM_ID })).resolves.toEqual({ issues: [mappedIssue] })
  })

  it('registers its secrets: domain, email and token required; webhook secret and base URL optional', () => {
    expect(jira.projectManagementJiraSecretDefinitions.map((d) => d.key)).toEqual([
      'JIRA_DOMAIN',
      'JIRA_EMAIL',
      'JIRA_API_TOKEN',
      'JIRA_WEBHOOK_SECRET',
      'JIRA_BASE_URL',
    ])
    expect(getSecretDefinition('JIRA_DOMAIN')).toMatchObject({ required: true })
    expect(getSecretDefinition('JIRA_EMAIL')).toMatchObject({ required: true })
    expect(getSecretDefinition('JIRA_API_TOKEN')).toMatchObject({ required: true })
    expect(getSecretDefinition('JIRA_WEBHOOK_SECRET')).toMatchObject({ required: false })
    expect(getSecretDefinition('JIRA_BASE_URL')).toMatchObject({ required: false })
  })

  it('names the fix in the config-missing error through the core', async () => {
    setProvider(provider)
    delete process.env.JIRA_DOMAIN

    await expect(listTeams()).rejects.toThrow(
      /JIRA_DOMAIN is not set — Project management is disabled/,
    )
  })

  it('exports exactly the documented surface', () => {
    expect(Object.keys(jira).sort()).toEqual(
      [
        'JIRA_API_PATH',
        'JIRA_DEFAULT_ISSUE_PAGE_SIZE',
        'JIRA_MAX_ISSUE_PAGE_SIZE',
        'JIRA_PREFERRED_ISSUE_TYPE',
        'JIRA_PRIORITY_NAMES',
        'JIRA_SIGNATURE_HEADER',
        'JIRA_TIMEOUT_MS',
        'JiraApiError',
        'adfToText',
        'jiraRequest',
        'jqlString',
        'projectManagementJiraSecretDefinitions',
        'provider',
        'textToAdf',
        'verifyWebhookSignature',
      ].sort(),
    )
    expect(jira.JIRA_DEFAULT_ISSUE_PAGE_SIZE).toBe(50)
    expect(jira.JIRA_MAX_ISSUE_PAGE_SIZE).toBe(100)
    expect(jira.JIRA_TIMEOUT_MS).toBe(15_000)
  })
})
