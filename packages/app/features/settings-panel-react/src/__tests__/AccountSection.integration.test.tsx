// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type AuthClient,
  type AuthProfileConstraint,
  createJWTAuthClient,
  type StorageAdapter,
  type UserProfile,
} from '@molecule/app-auth'
import { createSimpleI18nProvider, setProvider as setI18nProvider } from '@molecule/app-i18n'
import type * as AppReact from '@molecule/app-react'
import { AuthProvider, useProfileForm } from '@molecule/app-react'

import { AccountSection } from '../AccountSection.js'

const http = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }))
vi.mock('@molecule/app-react', async (importOriginal) => {
  const actual = await importOriginal<typeof AppReact>()
  return {
    ...actual,
    useHttpClient: () => http,
    useTranslation: () => ({
      t: (key: string, _values?: unknown, options?: { defaultValue?: string }) =>
        options?.defaultValue ?? key,
    }),
  }
})
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    sp: () => '',
    cn: (...parts: unknown[]) =>
      parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' '),
    stack: () => '',
    sectionHeading: '',
    formLabelSmall: '',
    textSize: () => '',
    textError: '',
    textMuted: '',
    borderWidth: () => '',
    borderColor: () => '',
    cornerRadius: () => '',
    flex: () => '',
    flex1: '',
    minW: () => '',
    shrink0: '',
    bgColor: () => '',
    textAlign: () => '',
    cursorPointer: '',
    transition: () => '',
    when: () => ({ bgColor: () => '' }),
  }),
}))
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Flex: (props: React.HTMLAttributes<HTMLDivElement>) => <div {...props} />,
  Icon: () => <span aria-hidden />,
  Input: ({
    label,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & { label?: string }) => (
    <>
      <input {...props} />
      {label && <label htmlFor={props.id}>{label}</label>}
    </>
  ),
  Spinner: () => <output aria-label="Saving" />,
}))

const token = [btoa('{}'), btoa(JSON.stringify({ exp: 9999999999 })), 'signature'].join('.')
function storage(): StorageAdapter {
  const values = new Map<string, string>()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    },
    removeItem: (key) => {
      values.delete(key)
    },
  }
}
function clientFor<T extends AuthProfileConstraint<T>>(user: T): AuthClient<T> {
  const client = createJWTAuthClient<T>({
    storage: storage(),
    profileEndpoint: '/configured-profile',
  })
  client.setSession({ accessToken: token, user })
  return client
}
function publishUpdates<T extends object>(client: AuthClient<T>): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(client, 'updateProfile').mockImplementation(async (patch) => {
    const saved = { ...client.getUser()!, ...patch }
    client.setUser(saved)
    return saved
  })
}
const control = (label: string): HTMLInputElement =>
  screen.getByLabelText(label) as HTMLInputElement
const first = { id: 'account-a', name: 'Alice', email: 'alice@example.test' }
const second = { id: 'account-b', name: 'Bob', email: 'bob@example.test' }

beforeEach(() => {
  http.get.mockReset()
  http.patch.mockReset()
  http.get.mockReturnValue(new Promise(() => {}))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setI18nProvider(createSimpleI18nProvider())
})

describe('AccountSection actual caller', () => {
  it('can hide the built-in name and email fields', async () => {
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    const view = (showName: boolean, showEmail: boolean): React.JSX.Element => (
      <AuthProvider client={client}>
        <AccountSection showName={showName} showEmail={showEmail}>
          <label>
            Username <input />
          </label>
        </AccountSection>
      </AuthProvider>
    )
    const { rerender } = render(view(false, true))
    expect(screen.queryByLabelText('Name')).toBeNull()
    fireEvent.change(control('Email'), { target: { value: 'invalid' } })
    rerender(view(true, false))
    expect(screen.queryByLabelText('Email')).toBeNull()
    fireEvent.change(control('Name'), { target: { value: 'Alice renamed' } })
    fireEvent.blur(control('Name'))
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith({ name: 'Alice renamed' }))
    rerender(view(false, false))
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect(screen.queryByLabelText('Email')).toBeNull()
    expect(screen.getByLabelText('Username').closest('section')?.querySelector('form')).toBeNull()
  })

  it('keeps a dirty name while a same-account background read refreshes pristine email', async () => {
    const client = clientFor<UserProfile>(first)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    fireEvent.change(control('Name'), { target: { value: 'Typed name' } })
    await act(async () => {
      client.setUser({ ...first, name: 'Server name', email: 'fresh@example.test' })
    })
    await waitFor(() => expect(control('Email').value).toBe('fresh@example.test'))
    expect(control('Name').value).toBe('Typed name')
  })

  it('resets controls when the authenticated account changes', async () => {
    const client = clientFor<UserProfile>(first)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    expect(control('Name').value).toBe('Alice')
    await act(async () => {
      client.setSession({ accessToken: token, user: second })
    })
    await waitFor(() => expect(control('Name').value).toBe('Bob'))
    expect(control('Email').value).toBe('bob@example.test')
  })

  it('submits only the changed field through the configured bonded profile transport on blur', async () => {
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    fireEvent.change(control('Name'), { target: { value: 'Alice edited' } })
    fireEvent.blur(control('Name'))
    await waitFor(() => expect(update).toHaveBeenCalledWith({ name: 'Alice edited' }))
    expect(http.patch).not.toHaveBeenCalled()
    expect(control('Name').value).toBe('Alice edited')
  })

  it('saves a changed name for a name-only account that has no email', async () => {
    const client = clientFor<UserProfile>({ id: 'phone-account', name: 'Pat' })
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    expect(control('Email').value).toBe('')
    fireEvent.change(control('Name'), { target: { value: 'Pat renamed' } })
    fireEvent.blur(control('Name'))
    await waitFor(() => expect(update).toHaveBeenCalledWith({ name: 'Pat renamed' }))
    expect(client.getUser()).toEqual({ id: 'phone-account', name: 'Pat renamed' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('refuses a malformed non-empty email with a field error, then saves the corrected one', async () => {
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    fireEvent.change(control('Email'), { target: { value: 'not-an-email' } })
    fireEvent.blur(control('Email'))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Invalid email address')
    expect(control('Email').getAttribute('aria-invalid')).toBe('true')
    expect(update).not.toHaveBeenCalled()

    fireEvent.change(control('Email'), { target: { value: 'alice@new.example.test' } })
    fireEvent.blur(control('Email'))
    await waitFor(() => expect(update).toHaveBeenCalledWith({ email: 'alice@new.example.test' }))
  })

  it('shows the malformed-email error in the active locale', async () => {
    setI18nProvider(
      createSimpleI18nProvider('fr', [
        {
          code: 'fr',
          name: 'Français',
          translations: { 'forms.invalidEmail': 'Adresse e-mail invalide' },
        },
      ]),
    )
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    fireEvent.change(control('Email'), { target: { value: 'not-an-email' } })
    fireEvent.blur(control('Email'))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Adresse e-mail invalide',
    )
    expect(update).not.toHaveBeenCalled()
  })

  it('never sends a blank email: clearing it keeps the stored address while the name saves', async () => {
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <AccountSection />
      </AuthProvider>,
    )
    fireEvent.change(control('Email'), { target: { value: '' } })
    fireEvent.change(control('Name'), { target: { value: 'Alice cleared' } })
    fireEvent.blur(control('Name'))
    await waitFor(() => expect(update).toHaveBeenCalledWith({ name: 'Alice cleared' }))
    expect(update).toHaveBeenCalledTimes(1)
    expect(client.getUser()?.email).toBe('alice@example.test')
  })
})

interface HandleUser {
  handle: string
  email: string
  displayName: string | null
  avatarUrl: string | null
}
type ContactValues = { displayName: string; avatarUrl: string }
function ContactForm({ client }: { client: AuthClient<HandleUser> }): React.ReactElement {
  const form = useProfileForm<HandleUser, ContactValues>({
    defaultValues: { displayName: '', avatarUrl: '' },
    getIdentity: (user) => user.handle,
    toValues: (user) => ({ displayName: user.displayName ?? '', avatarUrl: user.avatarUrl ?? '' }),
    toPatch: (changes) => ({
      ...('displayName' in changes ? { displayName: changes.displayName || null } : {}),
      ...('avatarUrl' in changes ? { avatarUrl: changes.avatarUrl || null } : {}),
    }),
  })
  return (
    <form aria-label="Contact" {...form.formProps}>
      <input aria-label="Display name" {...form.register('displayName')} />
      <input aria-label="Avatar URL" {...form.register('avatarUrl')} />
      <button type="submit">Save contact</button>
      <output aria-label="Contact client">{client.getUser()?.handle}</output>
    </form>
  )
}

describe('representative non-X1 custom aliases and custom-form counterexample', () => {
  it('clears nullable aliases and switches handle-keyed accounts without an id', async () => {
    const alice: HandleUser = {
      handle: 'alice',
      email: 'alice@example.test',
      displayName: 'Alice',
      avatarUrl: 'alice.png',
    }
    const client = clientFor<HandleUser>(alice)
    const update = publishUpdates(client)
    render(
      <AuthProvider client={client}>
        <ContactForm client={client} />
      </AuthProvider>,
    )
    fireEvent.change(control('Display name'), { target: { value: '' } })
    fireEvent.change(control('Avatar URL'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith({ displayName: null, avatarUrl: null }))
    await act(async () => {
      client.setSession({
        accessToken: token,
        user: {
          handle: 'robert',
          email: 'robert@example.test',
          displayName: 'Robert',
          avatarUrl: null,
        },
      })
    })
    await waitFor(() => expect(control('Display name').value).toBe('Robert'))
    expect(control('Avatar URL').value).toBe('')
    expect(screen.getByLabelText('Contact client').textContent).toBe('robert')
  })

  it('keeps a non-profile newsletter form local and does not call profile transport', async () => {
    const client = clientFor<UserProfile>(first)
    const update = publishUpdates(client)
    function NewsletterForm(): React.ReactElement {
      const [digest, setDigest] = useState(false)
      const [saved, setSaved] = useState(false)
      return (
        <form
          aria-label="Newsletter"
          onSubmit={(event) => {
            event.preventDefault()
            setSaved(true)
          }}
        >
          <input
            aria-label="Weekly digest"
            type="checkbox"
            checked={digest}
            onChange={(event) => setDigest(event.target.checked)}
          />
          <button type="submit">Save newsletter</button>
          {saved && <output aria-label="Newsletter state">{String(digest)}</output>}
        </form>
      )
    }
    render(
      <AuthProvider client={client}>
        <NewsletterForm />
      </AuthProvider>,
    )
    fireEvent.click(control('Weekly digest'))
    fireEvent.click(screen.getByRole('button', { name: 'Save newsletter' }))
    expect(screen.getByLabelText('Newsletter state').textContent).toBe('true')
    expect(update).not.toHaveBeenCalled()
    expect(http.patch).not.toHaveBeenCalled()
  })
})
