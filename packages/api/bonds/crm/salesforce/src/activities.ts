/**
 * Salesforce activity records beyond the core interface: `Task` (a to-do or
 * a logged call / email) and `Note` (free text attached to a record).
 *
 * @module
 */

import type { CrmProperties, CrmPropertyValue } from '@molecule/api-crm'

import { salesforceRequest } from './client.js'
import { isRecord } from './errors.js'
import { createdId, toSalesforceDate, toSalesforceFields } from './mapping.js'
import { KEY_PREFIXES, requireAnyId, toId18 } from './soql.js'

/** A task to create. */
export interface SalesforceTaskInput {
  /** What the task is (Salesforce's `Subject`, e.g. `'Follow up on the Pro plan trial'`). */
  subject: string
  /** The Contact or Lead the task is about (Salesforce's `WhoId`). */
  whoId?: string
  /** The record the task relates to — an Opportunity, an Account, … (Salesforce's `WhatId`). */
  whatId?: string
  /** Due date (ISO 8601 date, Salesforce's `ActivityDate`). */
  dueDate?: string
  /** The status picklist API value (e.g. `'Not Started'`, `'Completed'`); omitted = the org's default. */
  status?: string
  /** The priority picklist API value (e.g. `'Normal'`, `'High'`); omitted = the org's default. */
  priority?: string
  /** Longer text (Salesforce's `Description`). */
  description?: string
  /** Other Task fields by API name (e.g. `{ OwnerId: '005…', TaskSubtype: 'Call' }`); typed fields win. */
  properties?: CrmProperties
}

/** A note to create. */
export interface SalesforceNoteInput {
  /** The record the note is attached to: a Contact, Opportunity, Account, … (`ParentId`). */
  parentId: string
  /** The note's title (`Title`, up to 80 characters). */
  title: string
  /** The note's text (`Body`, up to 32,000 characters). */
  body?: string
  /** Whether only the owner and administrators can see it (`IsPrivate`). */
  isPrivate?: boolean
}

/** A record this module created. */
export interface SalesforceCreatedRecord {
  /** The new record's 18-character Salesforce id. */
  id: string
}

/**
 * Validates an optional text input.
 * @param value - The caller's value.
 * @param what - The field name, for the message.
 * @returns The value.
 * @throws {TypeError} When the value is present but not a string.
 */
const optionalText = (value: unknown, what: string): string | undefined => {
  if (value === undefined || typeof value === 'string') return value
  throw new TypeError(`${what} must be a string`)
}

/**
 * Validates a `WhoId`: a Contact or a Lead.
 * @param value - The caller's id.
 * @returns The canonical id, or `undefined` when absent.
 * @throws {TypeError} When the id is not a Contact or Lead id.
 */
const whoIdOf = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  const id = toId18(value)
  if (
    id !== undefined &&
    (id.startsWith(KEY_PREFIXES.Contact) || id.startsWith(KEY_PREFIXES.Lead))
  ) {
    return id
  }
  throw new TypeError(
    `whoId must be a Salesforce Contact (${KEY_PREFIXES.Contact}…) or Lead (${KEY_PREFIXES.Lead}…) id`,
  )
}

/**
 * Creates a Task — a to-do, or a call or email to log against a contact and
 * a deal. Not part of the core CRM interface: import it from this package.
 * @param input - The task fields.
 * @returns The new task's id.
 * @throws {TypeError} When `subject` is missing, an id is malformed, or a field cannot be sent.
 * @throws {SalesforceApiError} When Salesforce rejected the write or could not be reached.
 */
export const createTask = async (input: SalesforceTaskInput): Promise<SalesforceCreatedRecord> => {
  if (!isRecord(input) || typeof input.subject !== 'string' || input.subject.trim() === '') {
    throw new TypeError('createTask needs input.subject')
  }
  const typed: Record<string, CrmPropertyValue | undefined> = {
    Subject: input.subject,
    WhoId: whoIdOf(input.whoId),
    WhatId: input.whatId === undefined ? undefined : requireAnyId(input.whatId, 'whatId'),
    ActivityDate: toSalesforceDate(input.dueDate, 'dueDate'),
    Status: optionalText(input.status, 'status'),
    Priority: optionalText(input.priority, 'priority'),
    Description: optionalText(input.description, 'description'),
  }
  const response = await salesforceRequest({
    operation: 'createTask',
    method: 'POST',
    path: '/sobjects/Task',
    body: toSalesforceFields(typed, input.properties),
  })
  return { id: createdId('createTask', response, 'Task') }
}

/**
 * Creates a Note attached to a record (shown under its Notes & Attachments).
 * Not part of the core CRM interface: import it from this package.
 * @param input - The note fields.
 * @returns The new note's id.
 * @throws {TypeError} When `parentId` or `title` is missing or malformed.
 * @throws {SalesforceApiError} When Salesforce rejected the write or could not be reached.
 */
export const createNote = async (input: SalesforceNoteInput): Promise<SalesforceCreatedRecord> => {
  if (!isRecord(input)) throw new TypeError('createNote needs the note fields')
  const parentId = requireAnyId(input.parentId, 'parentId')
  if (typeof input.title !== 'string' || input.title.trim() === '') {
    throw new TypeError('createNote needs input.title')
  }
  if (input.isPrivate !== undefined && typeof input.isPrivate !== 'boolean') {
    throw new TypeError('isPrivate must be a boolean')
  }
  const typed: Record<string, CrmPropertyValue | undefined> = {
    ParentId: parentId,
    Title: input.title,
    Body: optionalText(input.body, 'body'),
    IsPrivate: input.isPrivate,
  }
  const response = await salesforceRequest({
    operation: 'createNote',
    method: 'POST',
    path: '/sobjects/Note',
    body: toSalesforceFields(typed, undefined),
  })
  return { id: createdId('createNote', response, 'Note') }
}
