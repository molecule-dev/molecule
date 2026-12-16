# @molecule/app-ui-nativewind

## 1.7.3

### Patch Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.7.2

### Patch Changes

- Drop web-only `transform-3d` utility class in `forDevice`.

## 1.7.1

### Patch Changes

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

## 1.7.0

### Minor Changes

- Apply NativeWind styles to native SVG elements.

### Patch Changes

- Select browser UI and ClassMap entries when Metro asserts both browser and React Native conditions.

## 1.6.0

### Minor Changes

- Draws checkbox and radio marks and styles table rows and cells on a device.

### Patch Changes

- Growing text areas follow responsive font sizes and the default line-height ratio.

## 1.5.0

### Minor Changes

- `splitForNative` takes the element's data attributes and applies a `data-[state=checked]:` class only when they match, so a checkbox, switch or tab shows its state on a device.
- `splitForNative` hands a descendant selector's classes (`[&_p]:leading-relaxed`) to descendants with that tag through `descendants`, so an alert description's bare text keeps its own line height on a device.
- `splitForNative` reads a CSS grid's columns, gaps, item alignment and spans by breakpoint (`grid`), and the device ClassMap names the breakpoints and the tags the web's reset makes blocks, so native elements lay out grids and replaced elements as the web does.
- `splitForNative` reads a grid's rows, the text's line height and which sizes the classes set, and ranks a matching `data-[…]:` class above the plain class it overrides; the device ClassMap keeps the web's container, spacer, page, header, responsive-visibility and grid-row classes; `TextField` gains date and time types, `defaultValue`, `required`, `minLength`, `pattern`, `cols`, `wrap` and `autoGrow`.
- Add `splitForNative`, which divides an element's classes into its view's and the text classes its text inherits, with web line heights and the icon glyph classes.
- `splitForNative` lays a flex container that names no direction in a row, as the web does, and reports the text's font weight; a Box takes a `title`.

### Patch Changes

- The preset paints Tailwind's default palette (`text-gray-400`, `bg-red-500`, …) in the web's colours.

## 1.4.0

### Minor Changes

- Add the Tailwind preset `@molecule/app-ui-nativewind/preset` (theme colours, fonts, animations and `moleculeContent()`), and rewrite every web class a device cannot apply.

## 1.3.0

### Minor Changes

- Implement the ClassMap's tone classes.

## 1.2.2

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.2.0

### Minor Changes

- 6fb7157: Add `hiddenBelow(breakpoint)` and `hiddenFrom(breakpoint)` to the ClassMap, for swapping desktop and phone surfaces in CSS.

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
  - @molecule/app-ui-tailwind@1.0.1
