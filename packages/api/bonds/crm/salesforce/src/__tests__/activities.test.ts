/**
 * Tests for the Task and Note helpers.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { createNote, createTask } from '../index.js'
import {
  ACCOUNT_ID,
  callAt,
  callLines,
  CONTACT_ID,
  created,
  DEAL_ID,
  jsonResponse,
  mockFetch,
  respondWith,
  sfError,
  useSalesforceTestEnv,
} from './helpers.js'

const TASK_ID = '00T000000000001EAA'
const NOTE_ID = '002000000000001AAA'
const LEAD_ID = '00Q000000000001EAA'

describe('activities', () => {
  useSalesforceTestEnv()

  describe('createTask', () => {
    it('creates a Task about a contact and a deal', async () => {
      respondWith(created(TASK_ID))

      const task = await createTask({
        subject: 'Onboarding call',
        whoId: '003A0000006Vm9r',
        whatId: DEAL_ID,
        dueDate: '2026-12-20',
        status: 'Not Started',
        priority: 'High',
        description: 'Walk through the Pro plan',
        properties: { TaskSubtype: 'Call', Subject: 'ignored' },
      })

      expect(callLines()).toEqual(['POST /sobjects/Task'])
      expect(callAt(0).body).toEqual({
        TaskSubtype: 'Call',
        Subject: 'Onboarding call',
        WhoId: CONTACT_ID,
        WhatId: DEAL_ID,
        ActivityDate: '2026-12-20',
        Status: 'Not Started',
        Priority: 'High',
        Description: 'Walk through the Pro plan',
      })
      expect(task).toEqual({ id: TASK_ID })
    })

    it('sends only the subject when nothing else is given', async () => {
      respondWith(created(TASK_ID))

      await createTask({ subject: 'Call back', whoId: LEAD_ID })

      expect(callAt(0).body).toEqual({ Subject: 'Call back', WhoId: LEAD_ID })
    })

    it.each([
      ['no subject', {}, /createTask needs input\.subject/],
      [
        'an Account as whoId',
        { subject: 's', whoId: ACCOUNT_ID },
        /whoId must be a Salesforce Contact \(003…\) or Lead \(00Q…\) id/,
      ],
      [
        'a malformed whatId',
        { subject: 's', whatId: "x' OR" },
        /whatId must be a Salesforce record id/,
      ],
      ['a bad due date', { subject: 's', dueDate: 'tomorrow' }, /dueDate must be an ISO 8601 date/],
      ['a non-string status', { subject: 's', status: 1 }, /status must be a string/],
    ])('throws a TypeError for %s before any request', async (_label, input, message) => {
      await expect(createTask(input as never)).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when Salesforce rejects the task', async () => {
      respondWith(
        sfError(400, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', 'Status: bad value', ['Status']),
      )

      await expect(createTask({ subject: 's', status: 'Nope' })).rejects.toMatchObject({
        operation: 'createTask',
        errorCode: 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST',
      })
    })

    it('throws when the create answer carries no Task id', async () => {
      respondWith(jsonResponse(201, { success: true }))
      await expect(createTask({ subject: 's' })).rejects.toThrow(
        'Salesforce createTask returned a body that is not a created Task',
      )
    })
  })

  describe('createNote', () => {
    it('creates a Note attached to a record', async () => {
      respondWith(created(NOTE_ID))

      const note = await createNote({
        parentId: DEAL_ID,
        title: 'Call notes',
        body: 'Wants annual billing.',
        isPrivate: true,
      })

      expect(callLines()).toEqual(['POST /sobjects/Note'])
      expect(callAt(0).body).toEqual({
        ParentId: DEAL_ID,
        Title: 'Call notes',
        Body: 'Wants annual billing.',
        IsPrivate: true,
      })
      expect(note).toEqual({ id: NOTE_ID })
    })

    it.each([
      ['no input', undefined, /createNote needs the note fields/],
      ['no parent', { title: 't' }, /parentId must be a Salesforce record id/],
      ['no title', { parentId: CONTACT_ID }, /createNote needs input\.title/],
      [
        'a non-boolean isPrivate',
        { parentId: CONTACT_ID, title: 't', isPrivate: 'yes' },
        /isPrivate must be a boolean/,
      ],
      ['a non-string body', { parentId: CONTACT_ID, title: 't', body: 5 }, /body must be a string/],
    ])('throws a TypeError for %s before any request', async (_label, input, message) => {
      await expect(createNote(input as never)).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
