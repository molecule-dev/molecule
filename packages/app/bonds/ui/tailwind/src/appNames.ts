/**
 * What an app declares beside the theme, read out of the text of its declaration files.
 *
 * @remarks
 * An app declares each colour, font family and style it uses for the type checker, by augmenting
 * the interface of `@molecule/app-ui` in a `.d.ts` file under its `src`:
 *
 * ```ts
 * // src/app-fonts.d.ts
 * export {}
 *
 * declare module '@molecule/app-ui' {
 *   interface AppFonts {
 *     Inter: true
 *   }
 * }
 * ```
 *
 * The type checker is not the only reader that needs the names. A build that hands a styling
 * tool the classes the app's calls return needs them, to list what a call with a value it cannot
 * see may return; and a lint rule that reads a class back into a call needs them, to know that
 * `font-['Inter']` names a family the app has. Both read the names with {@link appNamesIn}.
 *
 * @module
 */

import type { AppNames } from './primitives.js'

/** Each interface an app augments, and the names it declares. */
const INTERFACES = [
  ['AppColors', 'colours'],
  ['AppFonts', 'fonts'],
  ['AppStyles', 'styles'],
] as const

/**
 * The names an app declares, read from the text of its declaration files: the keys of every
 * `AppColors`, `AppFonts` and `AppStyles` interface in them.
 *
 * @example
 * ```ts
 * appNamesIn(["declare module '@molecule/app-ui' { interface AppFonts { Inter: true } }"])
 * // { colours: Set {}, fonts: Set { 'Inter' }, styles: Set {} }
 * ```
 *
 * @param texts - The text of the app's declaration files, in any order.
 * @returns The colours, font families and styles the app declares, each an empty set when it
 *   declares none.
 */
export function appNamesIn(texts: readonly string[]): AppNames {
  const names = {
    colours: new Set<string>(),
    fonts: new Set<string>(),
    styles: new Set<string>(),
  }
  for (const text of texts) {
    // A comment declares nothing: an example in one is no name.
    const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const [name, into] of INTERFACES) {
      for (const body of source.matchAll(
        new RegExp(`\\binterface\\s+${name}\\b[^{]*\\{([^}]*)\\}`, 'g'),
      )) {
        for (const key of body[1].matchAll(
          /(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*\??\s*:/g,
        )) {
          names[into].add(key[1] ?? key[2] ?? key[3])
        }
      }
    }
  }
  return names
}
