// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { FormEvent, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HttpError } from '@molecule/app-http'

import { PhoneVerification } from '../PhoneVerification.js'
import { PhoneVerificationModal } from '../PhoneVerificationModal.js'

const http = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useHttpClient: () => http,
  useTranslation: () => ({
    t: (
      key: string,
      values?: Record<string, string | number>,
      options?: { defaultValue?: string },
    ) => {
      let text = options?.defaultValue ?? key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          text = text.replace(`{{${k}}}`, String(v))
        }
      }
      return text
    },
  }),
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy({} as Record<string, unknown>, {
      get: (_target, prop) => {
        if (prop === 'cn') {
          return (...args: unknown[]) => args.filter(Boolean).join(' ')
        }
        return () => ''
      },
    }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Alert: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
  Badge: ({
    children,
    'data-mol-id': dataMolId,
  }: {
    children?: ReactNode
    'data-mol-id'?: string
  }) => <span data-mol-id={dataMolId}>{children}</span>,
  Button: ({
    children,
    onClick,
    type = 'button',
    disabled,
    loading,
    'data-mol-id': dataMolId,
  }: {
    children?: ReactNode
    onClick?: () => void
    type?: 'button' | 'submit' | 'reset'
    disabled?: boolean
    loading?: boolean
    'data-mol-id'?: string
  }) => (
    <button
      type={type}
      disabled={Boolean(disabled || loading)}
      onClick={onClick}
      data-mol-id={dataMolId}
    >
      {children}
    </button>
  ),
  Flex: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Input: ({
    label,
    value,
    onChange,
    name,
    type = 'text',
    placeholder,
    'data-mol-id': dataMolId,
  }: {
    label?: string
    value?: string
    onChange?: (event: { target: { value: string } }) => void
    name?: string
    type?: string
    placeholder?: string
    'data-mol-id'?: string
  }) => (
    <label>
      {label}
      <input
        name={name}
        type={type}
        placeholder={placeholder}
        value={value ?? ''}
        data-mol-id={dataMolId}
        onChange={(e) => onChange?.({ target: { value: e.target.value } })}
      />
    </label>
  ),
  Modal: ({ open, title, children }: { open: boolean; title?: string; children?: ReactNode }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    ) : null,
}))

vi.mock('@molecule/app-ui-react/elements', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Box: ({
    children,
    'data-mol-id': dataMolId,
    className,
  }: {
    children?: ReactNode
    'data-mol-id'?: string
    className?: string
  }) => (
    <div data-mol-id={dataMolId} className={className}>
      {children}
    </div>
  ),
  FormArea: ({
    children,
    onSubmit,
    noValidate,
  }: {
    children?: ReactNode
    onSubmit?: (event: FormEvent) => void
    noValidate?: boolean
  }) => (
    <form onSubmit={onSubmit} noValidate={noValidate}>
      {children}
    </form>
  ),
  Text: ({
    children,
    'data-mol-id': dataMolId,
  }: {
    children?: ReactNode
    'data-mol-id'?: string
  }) => <span data-mol-id={dataMolId}>{children}</span>,
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

describe('@molecule/app-phone-verification-react', () => {
  it('renders unverified state and completes two-step verification with auto-submit', async () => {
    const onRequestCode = vi.fn(async ({ phone }) => ({
      phone,
      maskedPhone: '+14•••••2671',
      resendAfterSeconds: 30,
    }))
    const onConfirmCode = vi.fn(async ({ phone }) => ({ verified: true, phone }))
    const onVerified = vi.fn()

    render(
      <PhoneVerification
        onRequestCode={onRequestCode}
        onConfirmCode={onConfirmCode}
        onVerified={onVerified}
      >
        <p data-testid="extra-help">Used for account recovery.</p>
      </PhoneVerification>,
    )

    expect(screen.getByText('Not set')).toBeTruthy()
    expect(screen.getByTestId('extra-help')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Verify phone' }))

    expect(screen.getByRole('dialog', { name: 'Verify phone number' })).toBeTruthy()

    // Empty submit surfaces inline validation without calling handler
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    expect(screen.getByRole('alert').textContent).toBe('Enter your phone number.')
    expect(onRequestCode).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '+14155552671' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))

    await waitFor(() => {
      expect(screen.getByText('Enter the verification code sent to +14•••••2671.')).toBeTruthy()
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '+14155552671' })

    // Entering 6 digits auto-submits confirmation and closes modal
    fireEvent.change(screen.getByLabelText('Verification code'), {
      target: { value: '123456' },
    })

    await waitFor(() => {
      expect(onConfirmCode).toHaveBeenCalledWith({ code: '123456', phone: '+14155552671' })
      expect(onVerified).toHaveBeenCalledWith('+14155552671')
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('requires password and two-factor re-authentication when changing a verified phone', async () => {
    const onRequestCode = vi.fn(async ({ phone }) => ({ phone }))
    render(
      <PhoneVerification
        phone="+14155550001"
        verified
        requirePasswordOnChange
        requireTwoFactorOnChange
        onRequestCode={onRequestCode}
      />,
    )

    expect(screen.getByText('Verified')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Change phone' }))
    expect(screen.getByRole('dialog', { name: 'Change phone number' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '+14155550002' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    expect(screen.getByRole('alert').textContent).toBe('Enter your current password.')

    fireEvent.change(screen.getByLabelText('Current password'), {
      target: { value: 'secret-pw' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    expect(screen.getByRole('alert').textContent).toBe('Enter your two-factor code.')

    fireEvent.change(screen.getByLabelText('Two-factor code'), {
      target: { value: '654321' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))

    await waitFor(() => {
      expect(onRequestCode).toHaveBeenCalledWith({
        phone: '+14155550002',
        currentPassword: 'secret-pw',
        twoFactorCode: '654321',
      })
    })
  })

  it('uses default HTTP endpoints when custom callbacks are omitted and surfaces server errors', async () => {
    const reqConfig = { url: '/api/phone-verification/request', method: 'POST' as const }
    http.post.mockRejectedValueOnce(
      new HttpError(
        'Too Many Requests',
        429,
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {},
          data: { error: 'Rate limit exceeded.' },
          config: reqConfig,
        },
        reqConfig,
      ),
    )
    http.post.mockResolvedValueOnce({ data: { phone: '+14155550003' } })
    http.post.mockResolvedValueOnce({ data: { verified: true, phone: '+14155550003' } })

    const onClose = vi.fn()
    const onVerified = vi.fn()
    render(
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onVerified={onVerified}
      />,
    )

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '+14155550003' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Rate limit exceeded.')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await waitFor(() => {
      expect(screen.getByLabelText('Verification code')).toBeTruthy()
    })
    expect(http.post).toHaveBeenCalledWith('/api/phone-verification/request', {
      phone: '+14155550003',
    })

    fireEvent.change(screen.getByLabelText('Verification code'), {
      target: { value: '777888' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify code' }))

    await waitFor(() => {
      expect(http.post).toHaveBeenCalledWith('/api/phone-verification/confirm', {
        code: '777888',
        phone: '+14155550003',
      })
      expect(onVerified).toHaveBeenCalledWith('+14155550003')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('displays local Error message thrown by custom onRequestCode and onConfirmCode', async () => {
    const onRequestCode = vi
      .fn()
      .mockRejectedValueOnce(new Error('Enter a valid phone number.'))
      .mockRejectedValueOnce(new Error('   '))
      .mockResolvedValueOnce({ phone: '+14155552671' })
    const onConfirmCode = vi
      .fn()
      .mockRejectedValueOnce(new Error('Verification code expired.'))
      .mockRejectedValueOnce(new Error('   '))
    const onClose = vi.fn()

    render(
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onRequestCode={onRequestCode}
        onConfirmCode={onConfirmCode}
      />,
    )

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '+14155552671' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Enter a valid phone number.')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Could not send verification code.')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await waitFor(() => {
      expect(screen.getByLabelText('Verification code')).toBeTruthy()
    })

    fireEvent.change(screen.getByLabelText('Verification code'), {
      target: { value: '123456' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify code' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Verification code expired.')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Verify code' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Could not verify code.')
    })
  })

  it('preserves server-normalized phone number when navigating back from code step', async () => {
    const onRequestCode = vi.fn(async () => ({ phone: '+14155552671' }))
    const onClose = vi.fn()

    render(
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onRequestCode={onRequestCode}
      />,
    )

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '415-555-2671' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))

    await waitFor(() => {
      expect(screen.getByText('Enter the verification code sent to +14155552671.')).toBeTruthy()
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '415-555-2671' })

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('+14155552671')

    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await waitFor(() => {
      expect(onRequestCode).toHaveBeenLastCalledWith({ phone: '+14155552671' })
    })
  })
})
