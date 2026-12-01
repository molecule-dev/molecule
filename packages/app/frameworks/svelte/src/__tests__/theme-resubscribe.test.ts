import { get } from 'svelte/store'
import { expect, it, vi } from 'vitest'

import { createLightTheme, type ThemeProvider } from '@molecule/app-theme'

import { createThemeStoresFromProvider } from '../stores/theme.js'

it('reads the current theme and name after the last subscriber leaves', () => {
  const light = createLightTheme({ name: 'light', mode: 'light' })
  const dark = createLightTheme({ name: 'dark', mode: 'dark' })
  let current = light
  const provider: ThemeProvider = {
    getTheme: () => current,
    subscribe: () => () => {},
    setTheme: vi.fn(),
    toggleMode: vi.fn(),
  }
  const stores = createThemeStoresFromProvider(provider)
  expect(get(stores.themeName)).toBe('light')
  current = dark
  expect(get(stores.theme)).toBe(dark)
  expect(get(stores.themeName)).toBe('dark')
  expect(get(stores.mode)).toBe('dark')
})
