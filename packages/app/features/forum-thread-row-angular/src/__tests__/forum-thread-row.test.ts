// @vitest-environment jsdom
/**
 * Unit tests of `ForumThreadRow` — the port of
 * `@molecule/app-forum-thread-row-react/src/__tests__/forum-thread-row.test.tsx`.
 * The React suite renders the component with mocked UI dependencies and
 * asserts the markup; this port mounts the same mocked tree through Angular's
 * real renderer (the same `createApplication` + JIT host approach the
 * conformance kit's Angular adapter uses) and asserts the same markup strings.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

// Proxy ClassMap echoing each accessed member back as its token (e.g.
// `cursorPointer`), so tests can assert which cm.* class was applied without
// a real bond — the same mock the React tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const {
  ForumThreadRow,
  ForumThreadRowBody,
  ForumThreadRowExcerpt,
  ForumThreadRowHeader,
  ForumThreadRowMeta,
  ForumThreadRowTags,
  ForumThreadRowTitle,
  ForumThreadRowVotes,
} = await import('../forum-thread-row.component.js')

/** A mounted spec host: its DOM, a props setter, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written
 * exactly the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown> | Type<unknown>[],
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: Array.isArray(component) ? component : [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    setProps: async (next: Record<string, unknown>) => {
      ref.instance.p = { ...ref.instance.p, ...next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

/** The component element's serialized start tag (class attribute included). */
const openTag = (host: HTMLElement): string => {
  const el = host.querySelector('article[mol-forum-thread-row]')
  if (!el) throw new Error('no ForumThreadRow host rendered')
  const attrs = Array.from(el.attributes)
    .map((a) => `${a.name}="${a.value}"`)
    .join(' ')
  return `<article ${attrs}>`.replace(' ="', '="')
}

const render = async (props: Record<string, unknown> = {}, content = ''): Promise<Mounted> => {
  const m = await mount(
    `<article mol-forum-thread-row [title]="p['title']" [excerpt]="p['excerpt']" [voteScore]="p['voteScore']" [replyCount]="p['replyCount']" [viewCount]="p['viewCount']" [pinned]="p['pinned']" [locked]="p['locked']" [author]="p['author']" [createdAt]="p['createdAt']" [onClick]="p['onClick']" [className]="p['className']">${content}</article>`,
    ForumThreadRow as Type<unknown>,
    props,
  )
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

describe('ForumThreadRow', () => {
  it('renders the title inside an <h3>', async () => {
    const m = await render({ title: 'How do I X?' })
    expect(m.host.innerHTML).toContain('<h3')
    expect(m.host.innerHTML).toContain('How do I X?')
  })

  it('renders the excerpt when present and omits it otherwise', async () => {
    const withExcerpt = await render({ title: 'T', excerpt: 'some body' })
    expect(withExcerpt.host.innerHTML).toContain('some body')
    const without = await render({ title: 'T' })
    expect(without.host.innerHTML).not.toContain('<p')
  })

  it('renders the vote score block when voteScore is set and no voteControls', async () => {
    const m = await render({ title: 'T', voteScore: 42 })
    expect(m.host.innerHTML).toContain('42')
    expect(m.host.innerHTML).toContain('votes')
  })

  it('renders voteControls in place of the score block when supplied', async () => {
    const m = await render(
      { title: 'T', voteScore: 42 },
      '<div slot="voteControls" data-votes></div>',
    )
    expect(m.host.innerHTML).toContain('data-votes=""')
    expect(m.host.innerHTML).not.toContain('votes</span>')
  })

  it('renders the pinned and locked badges', async () => {
    const m = await render({ title: 'T', pinned: true, locked: true })
    expect(m.host.innerHTML).toContain('aria-label="Pinned"')
    expect(m.host.innerHTML).toContain('aria-label="Locked"')
  })

  it('renders author, createdAt, reply and view counts', async () => {
    const m = await render({
      title: 'T',
      author: 'jane',
      createdAt: '2h ago',
      replyCount: 5,
      viewCount: 99,
    })
    expect(m.host.innerHTML).toContain('jane')
    expect(m.host.innerHTML).toContain('2h ago')
    expect(m.host.innerHTML).toContain('5 replies')
    expect(m.host.innerHTML).toContain('99 views')
  })

  it('renders the tags slot', async () => {
    const m = await render({ title: 'T' }, '<span slot="tags" data-tags></span>')
    expect(m.host.innerHTML).toContain('data-tags=""')
  })

  it('marks the row clickable only when onClick is supplied and forwards className', async () => {
    const clickable = await render({ title: 'T', onClick: () => {} })
    const open = clickable.host.querySelector('[data-mol-id="forum-thread-row-open"]')
    expect(open?.getAttribute('class')).toContain('cursorPointer')
    const plain = await render({ title: 'T', className: 'ftr-cls' })
    expect(plain.host.querySelector('[data-mol-id="forum-thread-row-open"]')).toBeNull()
    expect(openTag(plain.host)).not.toContain('cursorPointer')
    expect(openTag(plain.host)).toContain('ftr-cls')
  })

  it('clicking the open button calls onClick', async () => {
    const onClick = vi.fn()
    const m = await render({ title: 'T', onClick })
    m.host.querySelector<HTMLElement>('[data-mol-id="forum-thread-row-open"]')!.click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', async () => {
    const onClick = vi.fn()
    const m = await render({ title: 'T', onClick }, '<div slot="voteControls" data-votes></div>')
    m.host.querySelector<HTMLElement>('[data-votes]')!.click()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', async () => {
    const m = await render({ title: 'How do I reset my password?', onClick: () => {} })
    const open = m.host.querySelector('[data-mol-id="forum-thread-row-open"]')!
    const labelledby = open.getAttribute('aria-labelledby')
    expect(labelledby).toBeTruthy()
    const label = document.getElementById(labelledby!)
    expect(label?.tagName.toLowerCase()).toBe('h3')
    expect(label?.textContent?.trim()).toBe('How do I reset my password?')
  })

  it('without onClick there is no open button', async () => {
    const m = await render({ title: 'T' })
    expect(m.host.querySelector('[data-mol-id="forum-thread-row-open"]')).toBeNull()
    expect(m.host.querySelector('article')!.querySelector('button')).toBeNull()
  })

  it('click elsewhere in the row does not call onClick', async () => {
    const onClick = vi.fn()
    const m = await render({ title: 'T', onClick })
    m.host.querySelector('article')!.click()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('keeps a consumer list in order when an item is inserted in the middle of excerpt', async () => {
    const m = await render(
      { title: 'T', xs: ['a', 'c'] },
      `<ng-container ngProjectAs="[slot=excerpt]">@for (x of p['xs']; track x) {<b>{{ x }}</b>}</ng-container>`,
    )
    const labels = (): (string | null)[] =>
      Array.from(m.host.querySelectorAll('b')).map((el) => el.textContent)
    expect(labels()).toEqual(['a', 'c'])
    await m.setProps({ xs: ['a', 'b', 'c'] })
    expect(labels()).toEqual(['a', 'b', 'c'])
    await m.setProps({ xs: ['a', 'c'] })
    expect(labels()).toEqual(['a', 'c'])
  })

  it('shows and removes the excerpt wrapper in the pass where the consumer @if adds and removes its content', async () => {
    const m = await render(
      { title: 'T', on: false },
      `@if (p['on']) {<b slot="excerpt" data-excerpt>some body</b>}`,
    )
    // React: `{excerpt && <p>{excerpt}</p>}` — no <p> at all for an empty slot.
    expect(m.host.querySelector('p')).toBeNull()
    await m.setProps({ on: true })
    const excerpt = m.host.querySelector('p')
    expect(excerpt?.querySelector('[data-excerpt]')?.textContent).toBe('some body')
    expect(excerpt?.textContent?.trim()).toBe('some body')
    await m.setProps({ on: false })
    expect(m.host.querySelector('p')).toBeNull()
  })

  it('renders custom children without legacy title prop', async () => {
    const m = await render({ className: 'custom-row' }, '<span data-custom="">Custom thread</span>')
    expect(m.host.innerHTML).toContain('custom-row')
    expect(m.host.innerHTML).toContain('Custom thread')
    expect(m.host.innerHTML).not.toContain('<h3')
  })

  it('renders children alongside legacy thread content', async () => {
    const m = await render({ title: 'Legacy title' }, '<span data-extra="">Bookmark</span>')
    expect(m.host.innerHTML).toContain('Legacy title')
    expect(m.host.innerHTML).toContain('Bookmark')
  })

  it('renders compound sub-components with children and className', async () => {
    const m = await mount(
      `<article mol-forum-thread-row [className]="'root-cls'">
        <div mol-forum-thread-row-votes [className]="'votes-cls'" [dataMolId]="'ftr-votes'">12</div>
        <div mol-forum-thread-row-body [className]="'body-cls'" [dataMolId]="'ftr-body'">
          <header mol-forum-thread-row-header [className]="'hdr-cls'" [dataMolId]="'ftr-hdr'">
            <h3 mol-forum-thread-row-title [className]="'ttl-cls'" [dataMolId]="'ftr-ttl'">Q</h3>
          </header>
          <p mol-forum-thread-row-excerpt [className]="'exc-cls'" [dataMolId]="'ftr-exc'">Ex</p>
          <div mol-forum-thread-row-meta [className]="'meta-cls'" [dataMolId]="'ftr-meta'">Me</div>
          <div mol-forum-thread-row-tags [className]="'tags-cls'" [dataMolId]="'ftr-tags'">Tg</div>
        </div>
      </article>`,
      [
        ForumThreadRow as Type<unknown>,
        ForumThreadRowVotes as Type<unknown>,
        ForumThreadRowBody as Type<unknown>,
        ForumThreadRowHeader as Type<unknown>,
        ForumThreadRowTitle as Type<unknown>,
        ForumThreadRowExcerpt as Type<unknown>,
        ForumThreadRowMeta as Type<unknown>,
        ForumThreadRowTags as Type<unknown>,
      ],
    )
    mounted.push(m)
    expect(m.host.innerHTML).toContain('root-cls')
    expect(m.host.innerHTML).toContain('votes-cls')
    expect(m.host.innerHTML).toContain('data-mol-id="ftr-votes"')
    expect(m.host.innerHTML).toContain('body-cls')
    expect(m.host.innerHTML).toContain('hdr-cls')
    expect(m.host.innerHTML).toContain('ttl-cls')
    expect(m.host.innerHTML).toContain('exc-cls')
    expect(m.host.innerHTML).toContain('meta-cls')
    expect(m.host.innerHTML).toContain('tags-cls')
    expect(m.host.innerHTML).toContain('data-mol-id="ftr-tags"')
  })
})
