/**
 * `appNamesIn`: the colours, font families and styles an app declares for the type checker, read
 * from the text of its declaration files.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { appNamesIn } from '../appNames.js'

describe('appNamesIn', () => {
  it('reads the keys of each interface an app augments', () => {
    const names = appNamesIn([
      `export {}

declare module '@molecule/app-ui' {
  interface AppColors {
    'tile-absent': true
    accent: true
  }
}
`,
      `export {}

declare module '@molecule/app-ui' {
  interface AppFonts {
    Inter: true
    'noto-sans-jp': true
  }
  interface AppStyles {
    'dot-grid': true
    prose: true
  }
}
`,
    ])
    expect([...names.colours].sort()).toEqual(['accent', 'tile-absent'])
    expect([...names.fonts].sort()).toEqual(['Inter', 'noto-sans-jp'])
    expect([...names.styles].sort()).toEqual(['dot-grid', 'prose'])
  })

  it('gives empty sets where the app declares nothing', () => {
    const names = appNamesIn([])
    expect(names.colours.size).toBe(0)
    expect(names.fonts.size).toBe(0)
    expect(names.styles.size).toBe(0)
    expect([...appNamesIn(['export {}']).fonts]).toEqual([])
  })

  it('reads no name out of a comment, an example in one', () => {
    const names = appNamesIn([
      `declare module '@molecule/app-ui' {
  // interface AppFonts { InComment: true }
  /* interface AppStyles { InBlock: true } */
  interface AppColors {
    /** 'documented': true is how a key is written */
    real: true
  }
}
`,
    ])
    expect([...names.colours]).toEqual(['real'])
    expect(names.fonts.size).toBe(0)
    expect(names.styles.size).toBe(0)
  })

  it('reads a name written each of the three ways a key is written', () => {
    const names = appNamesIn([
      `interface AppFonts { bare: true, 'quoted': true, "double": true, optional?: true }`,
    ])
    expect([...names.fonts].sort()).toEqual(['bare', 'double', 'optional', 'quoted'])
  })

  it('reads an interface it is not told of as nothing', () => {
    // A member of another interface is no colour, family or style.
    const names = appNamesIn([`interface CustomIconNames { home: true }`])
    expect(names.colours.size + names.fonts.size + names.styles.size).toBe(0)
  })
})
