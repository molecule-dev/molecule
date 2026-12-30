import { EventEmitter } from 'node:events'

import type { ConsoleMessage, Page, Response, TestInfo } from '@playwright/test'
import { describe, expect, it } from 'vitest'

import { type E2ETransport, E2EUnsupportedError } from '@molecule/app-e2e'

import {
  type ConsoleGuardFixtures,
  expectHttpResponse,
  type ExpectHttpResponseFn,
  matchesAllowedConsoleError,
  withConsoleGuard,
} from '../console-guard.js'
import { createEvaluatePage } from '../page.js'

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
    // Clean anonymous startup: single response listener tracks unexpected errors
    // across the test lifecycle and detaches cleanly at teardown.
    let capturedHarness: FakePageHarness | undefined
    await runWithConsoleGuard(async ({ harness }) => {
      capturedHarness = harness
      expect(harness.listenerCount('response')).toBe(1)
      harness.emitHttpResponse({
        method: 'GET',
        url: 'http://127.0.0.1:4173/api/articles',
        status: 200,
      })
    })
    expect(capturedHarness?.listenerCount('response')).toBe(0)
    expect(capturedHarness?.listenerCount('console')).toBe(0)
    expect(capturedHarness?.listenerCount('pageerror')).toBe(0)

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
    let capturedHarness: FakePageHarness | undefined
    await runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
      capturedHarness = harness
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
      // Shared lifecycle response listener stays at 1 (no extra listener leaked) until teardown.
      expect(harness.listenerCount('response')).toBe(1)
    })
    expect(capturedHarness?.listenerCount('response')).toBe(0)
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

  it('correlates concrete URL/origin/status so expected GET /x 401 never swallows unrelated POST /x?b 401 or ambiguous POST /x 401', async () => {
    // Counterexample 1a: GET /x returns 401 (without emitting a console error) while unrelated
    // POST /x?b returns 401 WITH a console error -> must NOT swallow /x?b by count.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        const res = await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'concrete-url-scope',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: false,
            })
            harness.emitHttpResponse({
              method: 'POST',
              url: 'http://127.0.0.1:4173/x?b',
              status: 401,
              emitResourceError: true,
            })
          },
        )
        expect(res.correlatedConsoleErrors).toBe(0)
      }),
    ).rejects.toThrow(/http:\/\/127\.0\.0\.1:4173\/x\?b:0/)

    // Counterexample 1b: Both GET /x 401 and unrelated POST /x?b 401 emit console errors ->
    // only GET /x correlates, and POST /x?b still fails teardown.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        const res = await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'concrete-url-both-errors',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: true,
            })
            harness.emitHttpResponse({
              method: 'POST',
              url: 'http://127.0.0.1:4173/x?b',
              status: 401,
              emitResourceError: true,
            })
          },
        )
        expect(res.correlatedConsoleErrors).toBe(1)
      }),
    ).rejects.toThrow(/http:\/\/127\.0\.0\.1:4173\/x\?b:0/)

    // Counterexample 2: Unexpected POST /x 401 shares the exact same concrete URL and status
    // as expected GET /x 401 -> console error is ambiguous and must be retained.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        const res = await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'ambiguous-same-url',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: false,
            })
            harness.emitHttpResponse({
              method: 'POST',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: true,
            })
          },
        )
        expect(res.correlatedConsoleErrors).toBe(0)
      }),
    ).rejects.toThrow(/http:\/\/127\.0\.0\.1:4173\/x:0/)

    // Counterexample 3: Delayed console error from an earlier unexpected POST /x 401
    // (occurring BEFORE expectHttpResponse opens) arrives inside a subsequent
    // expectHttpResponse(GET /x 401) phase -> must NEVER be consumed by GET /x 401.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        // Unexpected POST /x 401 fires before the phase, with its console error delayed.
        harness.emitHttpResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4173/x',
          status: 401,
          emitResourceError: false,
        })
        const res = await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'subsequent-expected-get',
            count: 1,
          },
          async () => {
            // Delayed console.error from the earlier POST /x 401 arrives inside the phase.
            harness.emitConsoleError(
              'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
              'http://127.0.0.1:4173/x',
              0,
            )
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: false,
            })
          },
        )
        expect(res.count).toBe(1)
        expect(res.correlatedConsoleErrors).toBe(0)
      }),
    ).rejects.toThrow(/Browser console error\(s\) during test \(1\)/)

    // Counterexample 4: Unexpected POST /x 401 occurs between two phases and its delayed
    // console error arrives during phase 2 -> still rejected rather than consumed.
    await expect(
      runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
        await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'clean-phase-1',
            count: 1,
          },
          async () => {
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
            })
          },
        )
        // Unexpected POST /x 401 between phases with delayed console error.
        harness.emitHttpResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4173/x',
          status: 401,
          emitResourceError: false,
        })
        const res2 = await expectHttp(
          {
            method: 'GET',
            path: '/x',
            status: 401,
            phase: 'phase-2-after-unexpected-post',
            count: 1,
          },
          async () => {
            harness.emitConsoleError(
              'Failed to load resource: the server responded with a status of 401 (Unauthorized)',
              'http://127.0.0.1:4173/x',
              0,
            )
            harness.emitHttpResponse({
              method: 'GET',
              url: 'http://127.0.0.1:4173/x',
              status: 401,
              emitResourceError: false,
            })
          },
        )
        expect(res2.correlatedConsoleErrors).toBe(0)
      }),
    ).rejects.toThrow(/Browser console error\(s\) during test \(1\)/)

    // Positive control: two clean sequential expected GET /x 401 phases (with no unexpected
    // error responses) both correlate cleanly and pass teardown.
    await runWithConsoleGuard(async ({ harness, expectHttpResponse: expectHttp }) => {
      const r1 = await expectHttp(
        { method: 'GET', path: '/x', status: 401, phase: 'seq-1', count: 1 },
        async () => {
          harness.emitHttpResponse({
            method: 'GET',
            url: 'http://127.0.0.1:4173/x',
            status: 401,
          })
        },
      )
      const r2 = await expectHttp(
        { method: 'GET', path: '/x', status: 401, phase: 'seq-2', count: 1 },
        async () => {
          harness.emitHttpResponse({
            method: 'GET',
            url: 'http://127.0.0.1:4173/x',
            status: 401,
          })
        },
      )
      expect(r1.correlatedConsoleErrors).toBe(1)
      expect(r2.correlatedConsoleErrors).toBe(1)
    })
  })

  it('fails immediately with E2EUnsupportedError when expectHttpResponse runs on the preview/evaluate page provider', async () => {
    const transport: E2ETransport = {
      async evaluate() {
        return null
      },
      async navigate() {
        /* noop */
      },
      async viewport() {
        return { width: 1280, height: 720 }
      },
      url: () => 'http://127.0.0.1:4173/',
      on() {
        return () => {}
      },
      async close() {
        /* noop */
      },
    }
    const previewPage = await createEvaluatePage(transport, { bondName: 'the preview bond' })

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

    const testInfo = {
      annotations: [] as Array<{ type: string; description?: string }>,
      project: { use: { baseURL: 'http://127.0.0.1:4173' } },
    } as unknown as TestInfo

    let runInvoked = false
    try {
      await capturedFixtures.page(
        { page: previewPage },
        async (guardedPage) => {
          await capturedFixtures.expectHttpResponse(
            { page: guardedPage },
            async (expectHttpFixture) => {
              const expectHttp = expectHttpFixture as ExpectHttpResponseFn
              // Even with count: { min: 0, max: 1 }, preview provider must fail immediately
              // rather than silently passing or failing with a misleading observed-0 count.
              await expect(
                expectHttp(
                  {
                    method: 'GET',
                    path: '/api/users/me',
                    status: 401,
                    phase: 'preview-unsupported',
                    count: { min: 0, max: 1 },
                  },
                  async () => {
                    runInvoked = true
                  },
                ),
              ).rejects.toSatisfy(
                (err: unknown) =>
                  err instanceof E2EUnsupportedError &&
                  /expectHttpResponse\(\) is not supported by the preview bond/.test(err.message) &&
                  /MOL_E2E_PROVIDER=playwright/.test(err.message),
              )
            },
            testInfo,
          )
        },
        testInfo,
      )
      expect(runInvoked).toBe(false)
    } finally {
      await previewPage.close()
    }
  })

  it('fails immediately with E2EUnsupportedError when page lacks response listener methods', async () => {
    const partialPage = {
      url: () => 'http://127.0.0.1:4173/',
      on: () => partialPage,
      off: undefined,
    } as unknown as Page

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

    const testInfo = {
      annotations: [] as Array<{ type: string; description?: string }>,
      project: { use: { baseURL: 'http://127.0.0.1:4173' } },
    } as unknown as TestInfo

    await capturedFixtures.page(
      {
        page: {
          ...partialPage,
          on: () => partialPage,
          off: () => partialPage,
        } as unknown as Page,
      },
      async (guardedPage) => {
        // Simulate a provider whose page lacks `off` when expectHttpResponse runs.
        ;(guardedPage as unknown as { off?: unknown }).off = undefined
        await capturedFixtures.expectHttpResponse(
          { page: guardedPage },
          async (expectHttpFixture) => {
            const expectHttp = expectHttpFixture as ExpectHttpResponseFn
            await expect(
              expectHttp(
                {
                  method: 'GET',
                  path: '/api/users/me',
                  status: 401,
                  phase: 'missing-off',
                },
                async () => {},
              ),
            ).rejects.toBeInstanceOf(E2EUnsupportedError)
          },
          testInfo,
        )
        // Restore off for clean fixture teardown.
        ;(guardedPage as unknown as { off: () => unknown }).off = () => guardedPage
      },
      testInfo,
    )
  })
})
