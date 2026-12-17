import { describe, expect, it } from 'vitest'

import { en } from '../en.js'
import * as allLocales from '../index.js'
import { loadLocaleModule, localeCodes } from '../loader.js'

describe('@molecule/app-locales-phone-verification', () => {
  it('ships 79 locales matching all English keys', async () => {
    expect(localeCodes).toHaveLength(79)
    const expectedKeys = Object.keys(en).sort()
    for (const code of localeCodes) {
      const dict = await loadLocaleModule(code)
      expect(dict, `locale ${code}`).toBeDefined()
      expect(Object.keys(dict!).sort(), `keys for ${code}`).toEqual(expectedKeys)
    }
  })

  it('re-exports English dictionary from barrel and resolves regional fallback', async () => {
    expect(allLocales.en).toEqual(en)
    expect(await loadLocaleModule('en-US')).toEqual(en)
    expect(await loadLocaleModule('xx-UNKNOWN')).toBeUndefined()
  })
})
