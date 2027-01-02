# @molecule/app-ui-tailwind

## 1.9.3

### Patch Changes

- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.

## 1.9.2

### Patch Changes

- Hide the visual required asterisk in label and inside-field label pseudo-elements from browser accessible-name computation using empty CSS alternative text.

## 1.9.1

### Patch Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.9.0

### Minor Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.

## 1.8.5

### Patch Changes

- Clarify package Quick Starts, configuration options, CSS custom properties, and browser behavior documentation.

## 1.8.4

### Patch Changes

- Align margin notes to inner content headings past decorative marks and wrappers, clear empty-section phone panels and support block tap-to-pin in React, add optional barLabel in margin-notes-html, and avoid dynamic import.meta.env access in app-ui-tailwind SSR.

## 1.8.3

### Patch Changes

- Avoid duplicate `leading-normal` class on button sizes.

## 1.8.2

### Patch Changes

- Add semantic dark-mode Quill editor styling, restore pointer cursors on interactive controls, align line-variant tab underlines flush with their rail, and tighten button and dialog header layout.

## 1.8.1

### Patch Changes

- Keep ghost icon buttons borderless across semantic colors, align native select options with `text-align-last`, and use unitless numbers in enter/exit fade and zoom keyframes for smooth opacity interpolation.

## 1.8.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.7.1

### Patch Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 1.7.0

### Minor Changes

- The class map gains `statusDotNeutral`, the fill of a neutral status dot, so the notification badge and the status badge take every colour they draw from the class map and render as before.
- The class map gains typed style primitives for spacing, layout, size, type, theme colours, surfaces, effects and motion, each available under a condition through `cm.when(...)`.
  `classesUsedIn` reads the classes a source file's class-map calls return, for a build that hands them to its styling tool.
  `classCallSource` reads a class back into the call that returns it, so a lint rule can name that call for a class written as text and write it in its place.
  `classesUsedIn` reads an argument written `undefined` as the optional argument it stands for, so a call like `cm.borderWidth(undefined, 'bottom')` builds.
  A negative fraction of the parent's size (`-top-1/5`) is a length the typed primitives take.
  `theme.css` is the molecule theme on its own; `base.css` imports it and adds the list of every value a primitive can return, which only a build that cannot read the calls needs.
  A colour argument takes a colour of the standard palette (`emerald-500`), a colour the app declares in `src/app-colors.d.ts` (`tile-absent`), a CSS variable read where the element sits (`{ var: '--chart-color' }`) and `inherit`.
  `classCallSource` reads a class that names a colour of the app's when it is given the app's colour names.
  `classCallSource` reads a class written another way (`flex-shrink-0` for `shrink-0`) when it is told that the app's own build gives both spellings one rule.
  An interface an app augments with its own names, such as `CustomIconNames`, is declared the way TypeScript documents it.
  A condition names several states at once (`on: ['disabled', 'hover']`), the parts drawn before or after the content (`part: 'before'`), a list item's marker, right-to-left text, print, and the element's children (`children: true`).
  The class map gains `content`, `scrollMargin`, `tableBorders`, `snapType`, `snapAlign`, `snapStrictness`, `gridTemplate`, `gridAutoTracks`, `cornerRadii`, `fillNone`, `strokeWidth`, `notItalic`, `textWrap`, `ringInset`, `bgGradient` and `appStyle`.
  `shadow` takes a shadow described by its parts, inside the edge (`inset`) and at a share of its colour (`alpha`); `strokeColor` and `divider` take a share and a width; `fontWeight` takes a number; `gap`, `sp` and `lineHeight` take a number with its unit; a colour may be a hex number.
  `opacity` and `brightness` take a whole percent, and a fraction written as a literal no longer compiles, since the build would read it as that percent of one.
  `fontFamily` takes a font family the app declares in `src/app-fonts.d.ts`; `appStyle` names a style the app declares in `src/app-styles.d.ts`.
  `appNamesIn` reads the colours, font families and styles an app declares out of its declaration files, and `classesUsedIn` takes them, so a call that does not write such a name out stands for the declared ones too.
  `classCallSource` takes what the app declares, and reads a font family by its variable and a colour at a share of a whole written as a mix towards transparent.
  `DRAWS_NOTHING` names the classes the Tailwind build accepts that draw nothing on their own (`transform`, `filter`, `backdrop-filter`), and a font family whose name has a space in it is written as a class writes a space (`font-['Noto_Sans_JP']`).
  The spacing scale takes the half steps from four and a half to eleven and a half, and `sp` takes a margin of a logical side (`ms`, `me`), as the text's direction reads it.
  `classCallSource` reads a class with a minus in front of a value in brackets (`-top-[10%]`) and a text in double quotes (`content-[""]`) as the call for the way the class map writes it, when the app's build says the two are one rule.
  The class map gains `justifyItems`, `justifySelf`, `boxSizing`, `visibility`, `scrollBehavior`, `hideScrollbar`, `borderSpacing`, `outlineStyle`, `bgImage`, `rotateX`, `rotateY`, `skewX`, `skewY` and `preserve3d`; `grayscale` takes a whole percent, `borderWidth` and `verticalAlign` take a length, and `cursor` takes the resizing cursors.
  A condition names a group by a name (`name`), the children or the descendants of one kind (`children: 'button'`, `descendants: 'a'`), a width of the app's own (`from: { px: 480 }`), and a class that wins over the others (`important: true`).
  A grid track may be the least and the most it can take (`{ min: 0, max: { fr: 1 } }`), a gradient runs to a side or a corner (`to: 'bottom-right'`) and may have a stop at a share of a whole (`alpha`), a colour read from a variable names the colour shown where the variable is set to nothing (`fallback`), and `sp` takes the room a device keeps clear at an edge (`{ safeArea: 'bottom' }`).
  `CLASS_PHRASES` names the members that return several classes, and `foldClassPhrases` reads a class list with all of them in it as that one member (`[scrollbar-width:none] [&::-webkit-scrollbar]:hidden` is `cm.hideScrollbar`).
  `classCallSource` reads a gradient with its type written out (`[image:…]`), a class written to win by a `!` after it or before it, a full share of a grid's free room (`auto-rows-fr`), a word wrap by its CSS property (`[overflow-wrap:anywhere]`), and a spelling of a spelling (`-rotate-[60deg]`), each as the call for the way the class map writes it, when the app's build says the two are one rule.
  `classesUsedIn` reads a condition's width of the app's own as that width, never as a step of the theme's scale.
  The class map gains `enter` and `exit` for an element coming into or going out of view (`cm.enter({ opacity: 0, side: 'bottom' })`), with every side's slide in `theme.css` and phrase reading for the animation and its edge parts.
  `@molecule/app-ui` exports `createEchoClassMap` for testing components against the ClassMap interface without mocking individual methods, and `NativeClassSplit` accepts `viewStyle` and `textStyle` objects applied by `@molecule/app-ui-react-native` so native bonds work without Tailwind or NativeWind.
  `classesUsedIn` marks opaque condition widths (`cm.when({ from: { px: width } })`) as unseen instead of falling back to named breakpoints, unions conditional branches (`a ? c1 : c2`), and includes CSS-variable colour objects declared in the same file when expanding opaque colour variables.

### Patch Changes

- The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
  `MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.

## 1.6.0

### Minor Changes

- Add shared Express route helpers, optional follow/reaction peers and cascade comment cleanup for articles, optional guest commenting and trimmed body validation for articles and comments, and built-in skip-link and focus-visible accessibility styles.

## 1.5.1

### Patch Changes

- Types responsive and fixed grid column variants against the styling bond.

## 1.5.0

### Minor Changes

- Exports the checkbox and radio mark paths as `checkMarkPaths`, and adds `checkFieldMark` and `tableCellWithCheckbox` to the ClassMap.

## 1.4.0

### Minor Changes

- Export `base.css`'s colour tokens as data (`colorTokens`) and resolve a theme to their CSS variable values (`themeVariables`); `base.css` now defines `font-inherit`.

## 1.3.0

### Minor Changes

- Implement the ClassMap's tone classes.

### Patch Changes

- Every clickable surface is reachable and operable from the keyboard and named for screen readers, using native buttons and radios where they fit.

## 1.2.12

### Patch Changes

- `base.css` defines the `dark` variant on `[data-mol-mode='dark']`, so `dark:` utilities follow the active theme instead of the browser's color-scheme preference.

## 1.2.11

### Patch Changes

- Feature components style through ClassMap tokens instead of raw class names, so a styling bond swap restyles them too; the Tailwind bond renders the same classes as before.

## 1.2.10

### Patch Changes

- ClassMap tokens for truncated text, minimum width, `object-cover`, pointer events, a left-docked drawer and the user menu parts, with numeric sizes safelisted; the React and React Native components use them instead of raw class names.

## 1.2.9

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.2.8

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.6

### Patch Changes

- Switch: the track button now carries a 40×40 `after:` touch hit-area (visual sm/md/lg unchanged) — meets WCAG 2.5.8 by default instead of shipping 20–28px targets. ThemeToggle trigger grew from 30px to a 40×40 hit area (20px icon centered, visual unchanged).

## 1.2.5

### Patch Changes

- `accentCard` / `accentCardLabel` tokens; the Alert `left-accent` variant now renders the same inset rounded bar instead of a hard border-left.

## 1.2.4

### Patch Changes

- 44ba621: Search UI tokens: searchField, filterChip, kbd, resultList and friends, for search boxes and result lists.

## 1.2.3

### Patch Changes

- 55b76aa: Dialogs and bottom sheets render above other fixed layers (z-index 9999 / 9998).

## 1.2.2

### Patch Changes

- e15c19a: Fleet audit fixes: add `borderL` and `alertLeftAccent` class-map tokens, implement the previously-dropped Alert `variant="left-accent"` (status-colored 4px leading bar, React + Vue), and change the button icon/spinner spacing tokens from `mr-2`/`ml-2` to `shrink-0` (the button's own `gap` already provides spacing — the stacked margins made icons sit off-center).

## 1.2.1

### Patch Changes

- `Switch` has a 40×40 hit area centred on its track; the visual size is unchanged.

## 1.2.0

### Minor Changes

- 6fb7157: Add `hiddenBelow(breakpoint)` and `hiddenFrom(breakpoint)` to the ClassMap, for swapping desktop and phone surfaces in CSS.

## 1.1.2

### Patch Changes

- ae701e1: Dark theme: inline `code`, blockquote text, captions, and `kbd` hints inside `cm.prose` content now use theme tokens — they previously kept the typography plugin's light-theme ink and were nearly unreadable on dark backgrounds.

## 1.1.1

### Patch Changes

- 726053b: `appLayout` no longer pads the top by 55px (the shell's header renders in flow, so the pad cleared a header that never overlapped) and `headerBar` carries no background or shadow by default — apps that want a chrome bar pass their own header classes.

## 1.1.0

### Minor Changes

- 1f01d1f: Add `UIClassMap.touchTargetCompact` — a 36px coarse-pointer hit-area floor for inline CTAs in dense surfaces (banner/chat-card actions) where the full 44px `touchTarget` is visually heavy; chat notice-card actions with a semantic `color` now use it.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-styling@1.0.1
  - @molecule/app-ui@1.0.1
