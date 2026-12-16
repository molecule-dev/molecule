// @vitest-environment jsdom
/**
 * Composable `<span mol-chat-work-tray-item>` inside `<div mol-chat-panel>` and standalone.
 *
 * @module
 */

import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { provideDomPlacement, provideHttp, provideI18n, provideTheme } from '@molecule/app-angular'
import { provideChat, resetChatStoresForTests } from '@molecule/app-angular/chat'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { ChatPanel, ChatWorkTrayItem } from '../index.js'
import {
  buildChatProvider,
  buildRejectingHttpClient,
  PANEL_TEST_TIMEOUT_MS,
} from './chat-panel-harness.js'
import { buildThemeProvider } from './theme-test-provider.js'

const StandaloneHost = Component({
  selector: 'mol-work-tray-item-standalone-host',
  standalone: true,
  imports: [ChatWorkTrayItem],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `<span mol-chat-work-tray-item className="custom-tray-chip"><button type="button">3 updates</button></span>`,
})(class StandaloneTrayItemHost {})

const PanelTrayHost = Component({
  selector: 'mol-work-tray-item-panel-host',
  standalone: true,
  imports: [ChatPanel, ChatWorkTrayItem],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `<div mol-chat-panel projectId="proj-tray">@if (showItem) {<span mol-chat-work-tray-item className="updates-chip"><button type="button">4 updates</button></span>}</div>`,
})(
  class PanelTrayItemHost {
    showItem = true
  },
)

let current: {
  appRef: ApplicationRef
  ref: ComponentRef<unknown>
  container: HTMLElement
} | null = null

async function flush(): Promise<void> {
  if (!current) return
  for (let i = 0; i < 4; i++) {
    current.appRef.tick()
    await Promise.resolve()
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  current.appRef.tick()
}

async function mountHost<T>(hostType: Type<T>): Promise<{ instance: T; container: HTMLElement }> {
  if (current) {
    current.appRef.destroy()
    current.container.remove()
    current = null
  }
  document.body.innerHTML = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const i18n = createSimpleI18nProvider('en')
  setProvider(i18n)
  const appRef = await createApplication({
    providers: [
      provideZonelessChangeDetection(),
      provideDomPlacement(),
      provideI18n(i18n),
      provideTheme(buildThemeProvider()),
      provideHttp(buildRejectingHttpClient()),
      provideChat(buildChatProvider([])),
    ],
  })
  const ref = createComponent(hostType, { environmentInjector: appRef.injector })
  container.appendChild(ref.location.nativeElement as HTMLElement)
  appRef.attachView(ref.hostView)
  current = { appRef, ref, container }
  await flush()
  return { instance: ref.instance, container }
}

describe('ChatWorkTrayItem', () => {
  beforeEach(() => {
    setClassMap(classMap)
    setProvider(createSimpleI18nProvider('en'))
    setIconSet(new Proxy({}, { get: () => ({ paths: [] }) }) as never)
    resetChatStoresForTests()
  })

  afterEach(() => {
    if (current) {
      current.appRef.destroy()
      current.container.remove()
      current = null
    }
    document.body.innerHTML = ''
  })

  it(
    'renders inline with className outside a ChatPanel',
    async () => {
      const { container } = await mountHost(StandaloneHost)
      const item = container.querySelector<HTMLElement>('[data-mol-id="chat-work-tray-item"]')
      expect(item).not.toBeNull()
      expect(item?.tagName).toBe('SPAN')
      expect(item?.classList.contains('custom-tray-chip')).toBe(true)
      expect(item?.style.display).toBe('inline-flex')
      expect(item?.style.alignItems).toBe('center')
      expect(item?.style.gap).toBe('6px')
      expect(item?.textContent).toBe('3 updates')
    },
    PANEL_TEST_TIMEOUT_MS,
  )

  it(
    'opens WorkCard inside ChatPanel, hides while a popup is open, and closes on unmount',
    async () => {
      const { instance, container } = await mountHost(PanelTrayHost)

      const workCard = container.querySelector('[data-mol-id="work-card"]')
      expect(workCard).not.toBeNull()
      const item = workCard?.querySelector<HTMLElement>('[data-mol-id="chat-work-tray-item"]')
      expect(item).not.toBeNull()
      expect(item?.classList.contains('updates-chip')).toBe(true)
      expect(item?.textContent).toBe('4 updates')

      // Opening the slash command menu hides WorkCard and detaches the item until closed.
      const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
      expect(textarea).not.toBeNull()
      textarea!.value = '/'
      textarea!.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()

      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()

      // Closing the command menu brings WorkCard and the portaled item back.
      textarea!.value = ''
      textarea!.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()

      const restored = container.querySelector('[data-mol-id="work-card"]')
      expect(restored?.querySelector('[data-mol-id="chat-work-tray-item"]')?.textContent).toBe(
        '4 updates',
      )

      // Unmounting the item hides the work tray again when no other work is active.
      instance.showItem = false
      current!.ref.changeDetectorRef.markForCheck()
      await flush()

      expect(container.querySelector('[data-mol-id="work-card"]')).toBeNull()
      expect(container.querySelector('[data-mol-id="chat-work-tray-item"]')).toBeNull()
    },
    PANEL_TEST_TIMEOUT_MS,
  )
})
