# @molecule/app-ui-react-native

## 2.8.6

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.

## 2.8.5

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.6

## 2.8.4

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.5

## 2.8.3

### Patch Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.
- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.4

## 2.8.2

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.3

## 2.8.1

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.2

## 2.8.0

### Minor Changes

- Add controlled open state and icon-sized trigger to `UserMenu`, prevent initial position flicker in `Dropdown` and `Tooltip`, fix centered `Select` padding, and support `onClick` on `RichText`.

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.1

## 2.7.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.3.0

## 2.6.0

### Minor Changes

- Support composable `children` and `className` across all non-void UI kit components

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.2.0

## 2.5.1

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.1.1

## 2.5.0

### Minor Changes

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

## 2.4.2

### Patch Changes

- Type UI adapter component props, align prop exports across frameworks, and preserve accessible field and tab associations.

## 2.4.1

### Patch Changes

- Input, Textarea, and Select change handlers expose the field's string value through `event.target.value`.

## 2.4.0

### Minor Changes

- Support canvas drag passthrough, layout observation and positioned SVG drawing on React Native.

### Patch Changes

- Accepts the next major version of the framework binding.
- Match React DOM layout and dimensions in FormField and SkeletonText.
- Updated dependencies
- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.1.0

## 2.3.0

### Minor Changes

- Match the React kit’s browser components and submit named fields through FormArea on React Native Web.

### Patch Changes

- Updated dependencies
  - @molecule/app-react-ui-kit-components@1.0.1

## 2.2.0

### Minor Changes

- Support two-finger pinch and rebased drags on zoom surfaces, and carry hardware modifiers when React Native supplies pointer events.
- Pass element language to React Native accessibility and React Native Web.

### Patch Changes

- Restore default alert colors and use CSS skeleton animations on React Native Web.
- Fix focus and focus restoration in overlays and select fields on React Native Web.
- Import `FormArea` and `TextField` from the kit and submit with `Button type="submit"`, including in HTML forms on React Native Web.
- Fix RangeField imports when Vite loads the slider's CommonJS exports.
- Render a single spinner ring on React Native Web using ClassMap styles.

## 2.1.0

### Minor Changes

- Add native elements, overlay primitives, and file selection with validation.

### Patch Changes

- FileField keeps an explicit `tabIndex`, as the browser field does.

## 2.0.1

### Patch Changes

- Publish without an `./elements` entry point, since the package does not ship native elements yet.

## 2.0.0

### Major Changes

- Use `onValueChange` and `onCheckedChange` for native fields and eventless handlers for presses and focus. Requires `@molecule/app-ui` 1.13.0 or later.

## 1.0.10

### Patch Changes

- `Skeleton` and `Toast` create their `Animated.Value` once per mount in a lazy state initializer instead of on every render.

## 1.0.9

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 1.0.8

### Patch Changes

- Components read translations through `useTranslation()`, so their text changes language the moment the locale switches instead of on their next unrelated re-render.

## 1.0.7

### Patch Changes

- The clearable Input's clear button shows the close icon and is labelled "Clear" for screen readers, and Pagination and Table use the same English defaults as the other UI frameworks.

## 1.0.6

### Patch Changes

- ClassMap tokens for truncated text, minimum width, `object-cover`, pointer events, a left-docked drawer and the user menu parts, with numeric sizes safelisted; the React and React Native components use them instead of raw class names.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-i18n@1.0.1
  - @molecule/app-icons@1.0.1
  - @molecule/app-ui@1.0.1
