import { EventEmitter } from 'node:events'

import type { ConsoleMessage, Page, Response, TestInfo } from '@playwright/test'
import { describe, expect, it } from 'vitest'

import {
  type ConsoleGuardFixtures,
  expectHttpResponse,
  type ExpectHttpResponseFn,
  matchesAllowedConsoleError,
  withConsoleGuard,
} from '../console-guard.js'

interface FakePageHarness {
  page: Page
  setUrl: (url: string) => void
  emitConsoleError: (text: string, url?: string, lineNumber?: number) => void
  emitPageError: (error: Error) => void
  emitHttpResponse: (opts: {
    method: string
    url: string
    status: number
    statusText?: string
    emitResourceError?: boolean
  }) => void
  listenerCount: (event: string) => number
}

function createFakePage(initialUrl = 'http://127.0.0.1:4173/'): FakePageHarness {
  const emitter = new EventEmitter()
  let currentUrl = initialUrl
  const page = {
    url: () => currentUrl,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener)
      return page
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener)
      return page
    },
  } as unknown as Page

  const emitConsoleError = (text: string, url = '', lineNumber = 0): void => {
    const msg = {
      type: () => 'error',
      text: () => text,
      location: () => ({ url, lineNumber, columnNumber: 0 }),
    } as unknown as ConsoleMessage
    emitter.emit('console', msg)
  }

  const emitPageError = (error: Error): void => {
    emitter.emit('pageerror', error)
  }

  const emitHttpResponse: FakePageHarness['emitHttpResponse'] = ({
    method,
    url,
    status,
    statusText = status === 401 ? 'Unauthorized' : status === 500 ? 'Internal Server Error' : 'OK',
    emitResourceError = status >= 400,
  }) => {
    const response = {
      url: () => url,
      status: () => status,
      request: () => ({ method: () => method }),
    } as unknown as Response
    emitter.emit('response', response)
    if (emitResourceError) {
      emitConsoleError(
        `Failed to load resource: the server responded with a status of ${status} (${statusText})`,
        url,
        0,
      )
    }
  }

  return {
    page,
    setUrl: (url: string) => {
      currentUrl = url
    },
    emitConsoleError,
    emitPageError,
    emitHttpResponse,
    listenerCount: (event: string) => emitter.listenerCount(event),
  }
}

interface GuardedRunContext {
  harness: FakePageHarness
  testInfo: TestInfo
  expectHttpResponse: ExpectHttpResponseFn
}

/**
 * Executes `withConsoleGuard`'s `page` and `expectHttpResponse` fixture functions directly
 * against a fake Playwright `Page`, mirroring Playwright's fixture lifecycle.
 */
async function runWithConsoleGuard(
  body: (ctx: GuardedRunContext) => Promise<void>,
  options: { initialUrl?: string; baseURL?: string } = {},
): Promise<void> {
  type FixtureFn = (
    deps: Record<string, unknown>,
    use: (value: unknown) => Promise<void>,
    testInfo: TestInfo,
  ) => Promise<void>

  let capturedFixtures: Record<string, FixtureFn> = {}
  const fakeBase = {
    extend(fixtures: Record<string, FixtureFn>) {
      capturedFixtures = fixtures
      return fakeBase
    },
  }
  withConsoleGuard(fakeBase as unknown as Parameters<typeof withConsoleGuard>[0])

  const harness = createFakePage(options.initialUrl ?? 'http://127.0.0.1:4173/')
  const testInfo = {
    annotations: [] as Array<{ type: string; description?: string }>,
    project: { use: { baseURL: options.baseURL ?? 'http://127.0.0.1:4173' } },
  } as unknown as TestInfo

  await capturedFixtures.page(
    { page: harness.page },
    async (guardedPage) => {
      await capturedFixtures.expectHttpResponse(
        { page: guardedPage },
        async (expectHttpFixture) => {
          await body({
            harness,
            testInfo,
            expectHttpResponse: expectHttpFixture as ConsoleGuardFixtures['expectHttpResponse'],
          })
        },
        testInfo,
      )
    },
    testInfo,
  )
}

describe('matchesAllowedConsoleError', () => {
  it('matches msg.text(), msg.location().url, and combined diagnostic text', () => {
    const text = 'Failed to load resource: the server responded with a status of 401 (Unauthorized)'
    const url = 'http://127.0.0.1:4173/api/users/me'
    const loc = `${url}:0`

    expect(matchesAllowedConsoleError(text, 'status of 401', url, loc)).toBe(true)
    expect(matchesAllowedConsoleError(text, '/api/users/me', url, loc)).toBe(true)
    expect(matchesAllowedConsoleError(text, '401.*/api/users/me', url, loc)).toBe(true)
    expect(matchesAllowedConsoleError(text, '/api/other', url, loc)).toBe(false)
    // Invalid regex falls back to literal substring across text and URL.
    expect(matchesAllowedConsoleError(text, '[unclosed', url, loc)).toBe(false)
    expect(matchesAllowedConsoleError(text, 'http://127.0.0.1:4173/api/users/me', url, loc)).toBe(
      true,
    )
  })
})

describe('withConsoleGuard and expectHttpResponse', () => {
  it('allows URL-targeted allow-console-error annotations by matching msg.location().url', async () => {
    await runWithConsoleGuard(async ({ harness, testInfo }) => {
      testInfo.annotations.push({
        type: 'allow-console-error',
        description: '/api/session/check',
      })
      harness.emitConsoleError(
        'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
        'http://127.0.0.1:4173/api/session/check',
        0,
      )
    })

    await expect(
      runWithConsoleGuard(async ({ harness, testInfo }) => {
        testInfo.annotations.push({
          type: 'allow-console-error',
          description: '/api/session/check',
        })
        harness.emitConsoleError(
          'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
          'http://127.0.0.1:4173/api/other-endpoint',
          0,
        )
      }),
    ).rejects.toThrow(/Browser console error\(s\) during test \(1\)/)
  })

  it('anonymous startup: passes with no unauthenticated 401 and fails if an unexpected 401 fires', async () => {
    // Clean anonymous startup: zero requests to /api/users/me, zero response listeners attached.
    await runWithConsoleGuard(async ({ harness }) => {
      expect(harness.listenerCount('response')).toBe(0)
      harness.emitHttpResponse({
        method: 'GET',
        url: 'http://127.0.0.1:4173/api/articles',
        status: 200,
      })
    })

    // Anonymous startup that unexpectedly hits /api/users/me -> 401 fails (no global exemption).
    await expect(
      runWithConsoleGuard(async ({ harness }) => {
        harness.emitHttpResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4173/api/users/me',
          status: 401,
        })
      }),
    ).rejects.toThrow(/status of 401/)
  })

  it('expired-session restoration: correlates one scoped GET 401 and cleans up response listener', async () => {
    await runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
      const result = await expectHttp(
        {
          method: 'GET',
          path: '/api/users/me',
          status: 401,
          phase: 'expired-session-restore',
          count: 1,
        },
        async () => {
          expect(harness.listenerCount('response')).toBe(1)
          harness.emitHttpResponse({
            method: 'GET',
            url: 'http://127.0.0.1:4173/api/users/me',
            status: 401,
          })
          return 'restored-as-guest'
        },
      )

      expect(result).toMatchObject({
        phase: 'expired-session-restore',
        method: 'GET',
        path: '/api/users/me',
        status: 401,
        count: 1,
        correlatedConsoleErrors: 1,
        value: 'restored-as-guest',
      })
      // Response listener detaches as soon as the phase completes.
      expect(harness.listenerCount('response')).toBe(0)
    })
  })

  it('correlates out-of-order CDP delivery when console.error arrives just before response', async () => {
    await runWithConsoleGuard(async ({ harness }) => {
      const result = await expectHttpResponse(
        harness.page,
        {
          method: 'GET',
          path: '/api/users/me',
          status: 401,
          phase: 'cdp-order-check',
          count: 1,
        },
        async () => {
          harness.emitConsoleError(
            'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
            'http://127.0.0.1:4173/api/users/me',
            0,
          )
          harness.emitHttpResponse({
            method: 'GET',
            url: 'http://127.0.0.1:4173/api/users/me',
            status: 401,
            emitResourceError: false,
          })
        },
      )
      expect(result.count).toBe(1)
      expect(result.correlatedConsoleErrors).toBe(1)
    })
  })

  it('signed-in reload: succeeds cleanly with 200 and fails if a 401 was expected but never occurred', async () => {
    await runWithConsoleGuard(async ({ harness }) => {
      harness.emitHttpResponse({
        method: 'GET',
        url: 'http://127.0.0.1:4173/api/users/me',
        status: 200,
      })
    })

    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'signed-in-reload',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 200,
            })
          },
        )
      }),
    ).rejects.toThrow(
      /Expected HTTP response count mismatch in phase "signed-in-reload".*observed 0/,
    )
  })

  it('explicit logout: allows a scoped post-logout 401 probe only inside its phase and fails after phase exits', async () => {
    await runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
      harness.emitHttpResponse({
        method: 'POST',
        url: 'http://127.0.0.1:4173/api/users/logout',
        status: 200,
      })
      await expectHttp(
        {
          method: 'GET',
          path: '/api/users/me',
          status: 401,
          phase: 'post-logout-verify',
          count: 1,
        },
        async () => {
          harness.emitHttpResponse({
            method: 'GET',
            url: 'http://127.0.0.1:4173/api/users/me',
            status: 401,
          })
        },
      )
    })

    // A 401 occurring AFTER the scoped phase exits fails teardown.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'post-logout-verify',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
          },
        )
        harness.emitHttpResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4173/api/users/me',
          status: 401,
        })
      }),
    ).rejects.toThrow(/Browser console error\(s\) during test \(1\)/)
  })

  it('unexpected 401: fails on excess occurrences or wrong HTTP method', async () => {
    // Two 401s when count: 1 is expected.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'single-probe',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
          },
        )
      }),
    ).rejects.toThrow(/expected 1, observed 2/)

    // Wrong HTTP method (POST instead of GET) fails both count check and console correlation.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'wrong-method',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'POST',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
          },
        )
      }),
    ).rejects.toThrow(/expected 1, observed 0/)
  })

  it('unrelated endpoint or cross-origin URL: fails even when status matches', async () => {
    // Different same-origin endpoint returns 401 during /api/users/me phase.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'endpoint-scope',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/articles',
              status: 401,
            })
          },
        )
      }),
    ).rejects.toThrow(/\/api\/articles/)

    // Cross-origin URL with identical path is rejected upfront or never matched.
    await expect(
      runWithConsoleGuard(async ({ expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: 'https://other.example/api/users/me',
            status: 401,
            phase: 'cross-origin-reject',
            count: 1,
          },
          async () => {},
        )
      }),
    ).rejects.toThrow(/must be same-origin/)

    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'cross-origin-response',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'https://other.example/api/users/me',
              status: 401,
            })
          },
        )
      }),
    ).rejects.toThrow(/expected 1, observed 0/)
  })

  it('500 response: fails even on the exact expected endpoint and method', async () => {
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'status-strict',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 500,
            })
          },
        )
      }),
    ).rejects.toThrow(/status of 500/)
  })

  it('application exceptions: pageerror and app console.error fail even inside an expected 401 phase', async () => {
    // Uncaught pageerror inside expected 401 phase still fails.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'app-pageerror',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
            harness.emitPageError(new TypeError('Cannot read properties of undefined'))
          },
        )
      }),
    ).rejects.toThrow(/\[pageerror\] Cannot read properties of undefined/)

    // App console.error mentioning 401 and /api/users/me from app code still fails.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/api/users/me',
            status: 401,
            phase: 'app-console-error',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/api/users/me',
              status: 401,
            })
            harness.emitConsoleError(
              'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
              'http://127.0.0.1:4173/src/app.ts',
              42,
            )
          },
        )
      }),
    ).rejects.toThrow(/\/src\/app\.ts:42/)
  })
})
