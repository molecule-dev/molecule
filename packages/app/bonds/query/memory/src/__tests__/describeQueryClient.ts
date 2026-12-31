/**
 * The behavioural suite every query bond must pass. Duplicated verbatim in
 * `bonds/query/tanstack/src/__tests__/describeQueryClient.ts` (the core keeps
 * no test code, and bonds share nothing but the core's contract); change both.
 */
import { describe, expect, it, vi } from 'vitest'

import type { QueryClient, QueryClientConfig } from '@molecule/app-query'

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

/**
 * Runs the contract suite against a bond's client factory.
 *
 * @param name - The bond's name, for the suite title.
 * @param createClient - Creates a fresh client.
 */
export function describeQueryClient(
  name: string,
  createClient: (config?: QueryClientConfig) => QueryClient,
): void {
  describe(`${name} query client`, () => {
    it('normalizes fetched and explicitly set documents before observers receive them', async () => {
      const c = createClient()
      const key = ['normalized', { page: 1 }]
      const normalizeData = (rows: string[]) => [...new Set(rows)]
      const options = { key, fetch: async () => ['a', 'a', 'b'], normalizeData }
      const seen: string[][] = []
      const off = c.subscribe(options, (state) => {
        if (state.data) seen.push(state.data)
      })
      await c.fetch(options)
      c.set(key, ['b', 'b', 'c'])
      await tick()
      expect(c.get(key)).toEqual(['b', 'c'])
      expect(c.getState(key).data).toEqual(['b', 'c'])
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((rows) => rows.length === new Set(rows).size)).toBe(true)
      off()
      c.clear()
    })

    it('normalizes a fresh document seeded before the first configured fetch', async () => {
      const c = createClient()
      const key = ['seeded']
      c.set(key, ['a', 'a'])
      const fetch = vi.fn(async () => ['server'])
      expect(await c.fetch({ key, fetch, normalizeData: (rows) => [...new Set(rows)] })).toEqual([
        'a',
      ])
      expect(c.get(key)).toEqual(['a'])
      expect(fetch).not.toHaveBeenCalled()
      c.clear()
    })

    it('normalizes a fresh seed before the initial subscription callback', () => {
      const c = createClient()
      const key = ['seeded-observer']
      c.set(key, ['a', 'a'])
      const seen: unknown[] = []
      const off = c.subscribe(
        { key, fetch: async () => [], normalizeData: (rows) => [...new Set(rows)] },
        (state) => seen.push(state.data),
      )
      expect(seen[0]).toEqual(['a'])
      off()
      c.clear()
    })

    it('does not freshen or clear invalidation when normalizing an existing seed', async () => {
      const c = createClient()
      const key = ['invalidated-seed']
      c.set(key, ['stale', 'stale'])
      const before = c.getState(key).updatedAt
      c.invalidate(key)
      const fetch = vi.fn(async () => ['server', 'server'])
      expect(await c.fetch({ key, fetch, normalizeData: (rows) => [...new Set(rows)] })).toEqual([
        'server',
      ])
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(c.getState(key).updatedAt).toBeGreaterThanOrEqual(before!)
      c.clear()
    })

    it('registers normalization during prefetch and applies it to subsequent writes', async () => {
      const c = createClient()
      const options = {
        key: ['prefetched-normalized'],
        fetch: async () => ['a', 'a'],
        normalizeData: (rows: string[]) => [...new Set(rows)],
      }
      c.prefetch(options)
      await tick()
      expect(c.get(options.key)).toEqual(['a'])
      c.set(options.key, ['b', 'b'])
      expect(c.get(options.key)).toEqual(['b'])
      c.clear()
    })

    it('preserves repeated values in ordinary queries and drops projections on clear', async () => {
      const c = createClient()
      const key = ['ordinary-occurrences']
      const rows = [{ id: 'same' }, { id: 'same' }]
      expect(await c.fetch({ key, fetch: async () => rows })).toEqual(rows)
      c.set(key, rows)
      expect(c.get(key)).toEqual(rows)
      await c.fetch({
        key: ['formerly-normalized'],
        fetch: async () => ['a'],
        normalizeData: (values) => [...new Set(values)],
      })
      c.clear()
      c.set(['formerly-normalized'], ['a', 'a'])
      expect(c.get(['formerly-normalized'])).toEqual(['a', 'a'])
      c.clear()
    })

    it('does not cancel a pending read when a normalization rejects an explicit write', async () => {
      const c = createClient()
      const key = ['rejected-projection']
      let finish!: (value: number) => void
      const pending = c.fetch({
        key,
        fetch: () =>
          new Promise<number>((resolve) => {
            finish = resolve
          }),
        normalizeData: (value) => {
          if (value < 0) throw new Error('negative')
          return value
        },
      })
      await tick()
      expect(() => c.set(key, -1)).toThrow('negative')
      expect(c.getState(key).isFetching).toBe(true)
      finish(2)
      expect(await pending).toBe(2)
      expect(c.get(key)).toBe(2)
      c.clear()
    })

    it('reports idle for an unknown key and returns nothing synchronously', () => {
      const c = createClient()
      expect(c.get(['nope'])).toBeUndefined()
      expect(c.getState(['nope'])).toMatchObject({
        status: 'idle',
        data: undefined,
        isFetching: false,
      })
    })

    it('sets and gets by value-compared keys', () => {
      const c = createClient()
      c.set(['package', { id: 1, v: 2 }], 'doc')
      expect(c.get(['package', { v: 2, id: 1 }])).toBe('doc')
      expect(c.getState(['package', { id: 1, v: 2 }])).toMatchObject({
        status: 'success',
        data: 'doc',
      })
      expect(c.getState(['package', { id: 1, v: 2 }]).updatedAt).toBeTypeOf('number')
    })

    it('fetches once, caches, and shares a fetch in flight', async () => {
      const c = createClient()
      const fetch = vi.fn(async () => 'a')
      const [x, y] = await Promise.all([
        c.fetch({ key: ['k'], fetch }),
        c.fetch({ key: ['k'], fetch }),
      ])
      expect(x).toBe('a')
      expect(y).toBe('a')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(await c.fetch({ key: ['k'], fetch })).toBe('a')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(c.get(['k'])).toBe('a')
    })

    it('rejects a failed fetch, caches nothing, and tries again next time', async () => {
      const c = createClient()
      const fetch = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce('up')
      await expect(c.fetch({ key: ['k'], fetch })).rejects.toThrow('down')
      expect(c.get(['k'])).toBeUndefined()
      expect(c.getState(['k']).status).toBe('error')
      expect(await c.fetch({ key: ['k'], fetch })).toBe('up')
      expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('reports a rejection that is not an Error as an Error carrying it as cause', async () => {
      const c = createClient()
      const fetch = vi.fn().mockRejectedValueOnce('offline')
      const thrown = await c.fetch({ key: ['k'], fetch }).catch((error: unknown) => error)
      const { error, status } = c.getState(['k'])
      expect(status).toBe('error')
      expect(error).toBeInstanceOf(Error)
      expect(error?.message).toBe('offline')
      expect(error?.cause).toBe('offline')
      // The caller and the observers see the same failure, and every state read returns it.
      expect(thrown).toBe(error)
      expect(c.getState(['k']).error).toBe(error)
    })

    it('keeps an Error rejection as it is', async () => {
      const c = createClient()
      const failure = new Error('down')
      await c
        .fetch({ key: ['k'], fetch: vi.fn().mockRejectedValueOnce(failure) })
        .catch((_error) => {
          // The state is what this case reads.
        })
      expect(c.getState(['k']).error).toBe(failure)
    })

    it("accepts TanStack Query's staleTime and gcTime, with staleMs and gcMs winning", async () => {
      const fetch = vi.fn().mockResolvedValueOnce('one').mockResolvedValueOnce('two')
      const c = createClient({ staleTime: 60_000 })
      expect(await c.fetch({ key: ['k'], fetch })).toBe('one')
      expect(await c.fetch({ key: ['k'], fetch })).toBe('one')
      expect(await c.fetch({ key: ['k'], staleTime: 0, fetch })).toBe('two')
      const both = vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('b')
      expect(await c.fetch({ key: ['both'], staleMs: 60_000, staleTime: 0, fetch: both })).toBe('a')
      expect(await c.fetch({ key: ['both'], staleMs: 60_000, staleTime: 0, fetch: both })).toBe('a')
      expect(both).toHaveBeenCalledTimes(1)
      c.clear()
    })

    it('refetches once the document is stale', async () => {
      const c = createClient({ staleMs: 20 })
      const fetch = vi.fn().mockResolvedValueOnce('one').mockResolvedValueOnce('two')
      expect(await c.fetch({ key: ['k'], fetch })).toBe('one')
      expect(await c.fetch({ key: ['k'], fetch })).toBe('one')
      await new Promise((r) => setTimeout(r, 30))
      expect(await c.fetch({ key: ['k'], fetch })).toBe('two')
      expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('prefetches without throwing, and skips a fresh or in-flight document', async () => {
      const c = createClient()
      const fetch = vi.fn(async () => 'a')
      c.prefetch({ key: ['k'], fetch })
      c.prefetch({ key: ['k'], fetch })
      await tick()
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(c.get(['k'])).toBe('a')
      c.prefetch({ key: ['k'], fetch })
      await tick()
      expect(fetch).toHaveBeenCalledTimes(1)
      const failing = vi.fn(async () => {
        throw new Error('down')
      })
      expect(() => c.prefetch({ key: ['bad'], fetch: failing })).not.toThrow()
      await tick()
      expect(c.get(['bad'])).toBeUndefined()
    })

    it('invalidates a key and everything it prefixes', async () => {
      const c = createClient()
      const a = vi.fn(async () => 'a')
      const b = vi.fn(async () => 'b')
      const other = vi.fn(async () => 'o')
      await c.fetch({ key: ['package', 'a'], fetch: a })
      await c.fetch({ key: ['package', 'b'], fetch: b })
      await c.fetch({ key: ['template', 'x'], fetch: other })
      c.invalidate(['package'])
      await c.fetch({ key: ['package', 'a'], fetch: a })
      await c.fetch({ key: ['package', 'b'], fetch: b })
      await c.fetch({ key: ['template', 'x'], fetch: other })
      expect(a).toHaveBeenCalledTimes(2)
      expect(b).toHaveBeenCalledTimes(2)
      expect(other).toHaveBeenCalledTimes(1)
    })

    it('subscribes: emits loading then success, refetches stale data while showing it, and unsubscribes', async () => {
      const c = createClient({ staleMs: 20 })
      const fetch = vi.fn().mockResolvedValueOnce('one').mockResolvedValueOnce('two')
      const seen: string[] = []
      const off = c.subscribe({ key: ['k'], fetch }, (s) =>
        seen.push(`${s.status}:${s.data ?? '-'}:${s.isFetching ? 'f' : 'i'}`),
      )
      await tick()
      await tick()
      expect(seen[0]).toMatch(/^(idle|loading):-:/)
      expect(seen.at(-1)).toBe('success:one:i')
      await new Promise((r) => setTimeout(r, 30))
      const before = seen.length
      const off2 = c.subscribe({ key: ['k'], fetch }, (s) =>
        seen.push(`${s.status}:${s.data ?? '-'}:${s.isFetching ? 'f' : 'i'}`),
      )
      await tick()
      await tick()
      expect(seen.slice(before)[0]).toMatch(/^success:one:/)
      expect(seen.at(-1)).toBe('success:two:i')
      expect(fetch).toHaveBeenCalledTimes(2)
      off()
      off2()
      const count = seen.length
      c.set(['k'], 'three')
      await tick()
      expect(seen.length).toBe(count)
    })

    it('does not let an older fetch overwrite a newer set', async () => {
      const c = createClient()
      c.set(['doc'], 'before')
      c.invalidate(['doc'])
      let resolveFetch!: (value: string) => void
      const fetch = vi.fn(
        (_signal: AbortSignal) =>
          new Promise<string>((resolve) => {
            resolveFetch = resolve
          }),
      )
      const pending = c.fetch({ key: ['doc'], fetch })
      const settled = Promise.allSettled([pending])
      const seen: string[] = []
      const off = c.subscribe({ key: ['doc'], fetch }, (state) => seen.push(state.data ?? '-'))

      c.set(['doc'], 'mutation')
      expect(c.get(['doc'])).toBe('mutation')
      expect(c.getState(['doc'])).toMatchObject({ data: 'mutation', status: 'success' })

      resolveFetch('stale')
      await settled
      await tick()
      expect(c.get(['doc'])).toBe('mutation')
      expect(seen.at(-1)).toBe('mutation')
      expect(c.getState(['doc'])).toMatchObject({
        data: 'mutation',
        status: 'success',
        error: undefined,
        isFetching: false,
      })
      off()
    })

    it('keeps a saved document successful after superseding its first pending read', async () => {
      const c = createClient()
      let finish!: (value: string) => void
      const fetch = () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
      const states: string[] = []
      const off = c.subscribe({ key: ['inventory', 'first-read'], fetch }, (state) =>
        states.push(state.status),
      )
      await tick()
      c.set(['inventory', 'first-read'], 'saved')
      finish('old')
      await tick()
      await tick()
      expect(c.getState(['inventory', 'first-read'])).toMatchObject({
        data: 'saved',
        status: 'success',
        error: undefined,
        isFetching: false,
      })
      expect(states.at(-1)).toBe('success')
      off()
    })

    it('leaves an in-flight fetch for a different key untouched by set', async () => {
      const c = createClient()
      let resolveTarget!: (value: string) => void
      let resolveOther!: (value: string) => void
      const target = c.fetch({
        key: ['doc', 'a'],
        fetch: () =>
          new Promise<string>((resolve) => {
            resolveTarget = resolve
          }),
      })
      const targetSettled = Promise.allSettled([target])
      const other = c.fetch({
        key: ['doc', 'a', 'detail'],
        fetch: () =>
          new Promise<string>((resolve) => {
            resolveOther = resolve
          }),
      })

      c.set(['doc', 'a'], 'mutation')
      resolveOther('other')
      expect(await other).toBe('other')
      expect(c.get(['doc', 'a', 'detail'])).toBe('other')
      expect(c.getState(['doc', 'a', 'detail']).isFetching).toBe(false)

      resolveTarget('stale')
      await targetSettled
      expect(c.get(['doc', 'a'])).toBe('mutation')
    })

    it('commits a new fetch after invalidate when set does not supersede it', async () => {
      const c = createClient()
      c.set(['doc'], 'before')
      c.invalidate(['doc'])
      expect(await c.fetch({ key: ['doc'], fetch: async () => 'after' })).toBe('after')
      expect(c.get(['doc'])).toBe('after')
    })

    it('populates boolean isLoading for initial loads only, distinct from background isFetching', async () => {
      const c = createClient({ staleMs: 20 })
      const key = ['loading-contract']

      // Unknown key is idle.
      expect(c.getState(key)).toMatchObject({
        status: 'idle',
        isLoading: false,
        isFetching: false,
      })

      // Initial fetch has no cached data: both isLoading and isFetching are true.
      let finishInitial!: (value: string) => void
      const initial = c.fetch({
        key,
        fetch: () =>
          new Promise<string>((resolve) => {
            finishInitial = resolve
          }),
      })
      await tick()
      expect(c.getState(key)).toMatchObject({
        status: 'loading',
        isLoading: true,
        isFetching: true,
      })

      // Success clears both.
      finishInitial('v1')
      expect(await initial).toBe('v1')
      expect(c.getState(key)).toMatchObject({
        status: 'success',
        data: 'v1',
        isLoading: false,
        isFetching: false,
      })

      // Background refetch with stale data keeps isLoading false while isFetching is true.
      c.invalidate(key)
      let finishRefetch!: (value: string) => void
      const refetch = c.fetch({
        key,
        fetch: () =>
          new Promise<string>((resolve) => {
            finishRefetch = resolve
          }),
      })
      await tick()
      expect(c.getState(key)).toMatchObject({
        status: 'success',
        data: 'v1',
        isLoading: false,
        isFetching: true,
      })
      finishRefetch('v2')
      expect(await refetch).toBe('v2')
      expect(c.getState(key)).toMatchObject({
        status: 'success',
        data: 'v2',
        isLoading: false,
        isFetching: false,
      })

      // Failed initial fetch clears both.
      await expect(
        c.fetch({
          key: ['loading-error'],
          fetch: async () => {
            throw new Error('boom')
          },
        }),
      ).rejects.toThrow('boom')
      expect(c.getState(['loading-error'])).toMatchObject({
        status: 'error',
        isLoading: false,
        isFetching: false,
      })

      // Explicit set clears both.
      c.set(['loading-set'], 'seeded')
      expect(c.getState(['loading-set'])).toMatchObject({
        status: 'success',
        data: 'seeded',
        isLoading: false,
        isFetching: false,
      })
      c.clear()
    })

    it('clears everything', async () => {
      const c = createClient()
      await c.fetch({ key: ['k'], fetch: async () => 'a' })
      c.clear()
      expect(c.get(['k'])).toBeUndefined()
      expect(c.getState(['k']).status).toBe('idle')
    })
  })
}
