# @molecule/app-ui

## 1.26.4

### Patch Changes

- Clarify comment router HTTP status precedence, enrich UIClassMap and DisplayBox JSDoc pointers, and remove em-dashes from mock-server package documentation.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.26.3

### Patch Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

## 1.26.2

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.26.1

### Patch Changes

- Clarify option contracts, layout behavior, and runnable Quick Start documentation.

## 1.26.0

### Minor Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.25.0

### Minor Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.

## 1.24.0

### Minor Changes

- Automatically flip tooltips away from overlapping visible form inputs (`input`, `textarea`, `select`, `contenteditable`) whenever a clear side fits in the viewport.

### Patch Changes

- Use a gentle opacity pulse for the spinner under reduced motion, drop software-GPU pausing on the transform-only chat accent stripe, and avoid misclassifying multi-line tool errors containing "not found" as Not found.

## 1.23.1

### Patch Changes

- Use GPU-composited CSS transform and opacity animations for the molecule spinner mark and IDE chat user-message accent stripe to eliminate per-frame CPU/GPU rasterization.

## 1.23.0

### Minor Changes

- Add `offset` positioning prop to `Dropdown`, streamline `LoadErrorBanner` into a compact inline row that merges `className`, and add a dedicated `title` header to the `UserMenu` drawer.

## 1.22.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.21.0

### Minor Changes

- Support composable `children` and `className` across all non-void UI kit components

## 1.20.0

### Minor Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 1.19.0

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

## 1.18.1

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.18.0

### Minor Changes

- Input, Textarea, and Select change handlers expose the field's string value through `event.target.value`.

## 1.17.0

### Minor Changes

- Add block text, drag passthrough and positioned native SVG viewports for canvas editing.

## 1.16.0

### Minor Changes

- Add portable focal wheel and two-finger pinch samples and a top-left content transform for gesture surfaces.
- Add an optional BCP 47 language tag to shared element props.

## 1.15.0

### Minor Changes

- Expose the typed text value from FloatingInput in every renderer. Use onValueChange in React, Solid, and Svelte, and the valueChange event in Vue and Angular.

## 1.14.0

### Minor Changes

- Support separate file browse triggers and configurable browser drop behavior.

## 1.13.0

### Minor Changes

- Add shared value callbacks for text fields, checkboxes, and switches.

## 1.12.0

### Minor Changes

- Adds the FileField contract for ordered, portable file selections.

## 1.11.0

### Minor Changes

- Modal takes `initialFocus`, the control that receives focus when it opens, and PromptDialog uses it to focus its input.
- Adds renderer-neutral overlay geometry, outside press options and toast countdowns.

## 1.10.0

### Minor Changes

- Adds disclosure and thematic break contracts, address containers, and typed number and date field bounds.
- Adds element drag, touch observation, and secondary activation contracts.
- Add two-axis scroll offsets, secondary press actions, and authored select defaults.
- Adds `fieldLayout`, the shared flex-column layout for form field wrappers.
- Add typed element prop forwarding, viewport measurement, native accessibility grouping and composition-aware text field keys.
- Adds the shared `PulseDots` props and the `typingPulse` ClassMap motion recipe.
- Adds renderer-neutral SVG definitions, image, metadata, and paint contracts.
- Adds centered cover images for boxes, text selection for field handles, and control over the range input's attribute position.

## 1.9.0

### Minor Changes

- Add renderer-neutral overlay types (`OverlayLayerOptions`, `OverlayTarget`, `OverlayFocusOptions`, `OverlayDismissReason`, `OverlayLayerKind`, `OverlayAnchorGeometry`) and a `tabIndex` prop on the scroll area's frame.
- 7a92839: Add renderer-neutral types for single and multiple select fields.

## 1.8.0

### Minor Changes

- Adds shared props for literal anchors and types automatic margins in the ClassMap spacing utility.
- Add element props for input hints, hidden state, translation, numeric ARIA, paste, mouse events and SVG interaction.
- Add the shared RangeField props for numeric sliders.

## 1.7.0

### Minor Changes

- Types for the FormArea, Fieldset, CheckField, TableBox and TableCell elements, and `aria-sort` on the shared ARIA attributes.
- `ElementLinkProps.target` accepts any browsing-context keyword or name.

### Patch Changes

- Native ClassMaps can report the exact line height at each breakpoint.

## 1.6.1

### Patch Changes

- The elements' boolean ARIA props take `'true'` and `'false'` as React DOM does.

## 1.6.0

### Minor Changes

- `splitForNative` takes the element's data attributes and applies a `data-[state=checked]:` class only when they match, so a checkbox, switch or tab shows its state on a device.
- `splitForNative` hands a descendant selector's classes (`[&_p]:leading-relaxed`) to descendants with that tag through `descendants`, so an alert description's bare text keeps its own line height on a device.
- Add renderer-neutral element prop types (`BoxProps`, `TextProps`, `PressableProps`, `GlyphIconProps` and others) and the ClassMap's native class split.
- Icon, Alert and Avatar render with the elements; the elements add `SvgMarkup`, path fill rules and image `onLoad`/`onError`, and `renderIcon` draws an icon set's prebuilt markup glyphs.
- `splitForNative` reads a CSS grid's columns, gaps, item alignment and spans by breakpoint (`grid`), and the device ClassMap names the breakpoints and the tags the web's reset makes blocks, so native elements lay out grids and replaced elements as the web does.
- `splitForNative` reads a grid's rows, the text's line height and which sizes the classes set, and ranks a matching `data-[…]:` class above the plain class it overrides; the device ClassMap keeps the web's container, spacer, page, header, responsive-visibility and grid-row classes; `TextField` gains date and time types, `defaultValue`, `required`, `minLength`, `pattern`, `cols`, `wrap` and `autoGrow`.
- A Box takes the interaction handlers; Badge, Separator and Skeleton render with the elements, and Card renders as one element.
- Card and its header, title, description, content and footer render with the elements; the sections take `CardSectionProps`.
- Input, Textarea and FloatingInput render with the elements; FloatingInput takes `FloatingInputProps`.
- `splitForNative` lays a flex container that names no direction in a row, as the web does, and reports the text's font weight; a Box takes a `title`.

## 1.5.0

### Minor Changes

- Adds `KitEvent`, `KitMouseEvent`, `KitKeyboardEvent`, `KitFocusEvent` and `KitModifierKeys`, the event members every UI kit passes to a component's handlers. `BaseProps` now documents which element a component's ref receives, and that `disabled` disables the controls a component renders.

### Patch Changes

- A handler written for the event a kit passes, such as `(event: Event) => void` on the Vue, Solid, Svelte and Angular kits, is accepted by the kits' handler props again; an unannotated handler's event is still `KitEvent`.

## 1.4.0

### Minor Changes

- UIClassMap gains textTone, bgTone, borderTone, textOnTone and bgScrim, so a component colours a status from the theme instead of a hex value.

## 1.3.11

### Patch Changes

- Feature components style through ClassMap tokens instead of raw class names, so a styling bond swap restyles them too; the Tailwind bond renders the same classes as before.

## 1.3.10

### Patch Changes

- ClassMap tokens for truncated text, minimum width, `object-cover`, pointer events, a left-docked drawer and the user menu parts, with numeric sizes safelisted; the React and React Native components use them instead of raw class names.

## 1.3.9

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.3.7

### Patch Changes

- e7a285d: A request-supplied stylesheet is used by its own class names written directly in `className` — ClassMap governs molecule's utilities, not a supplied stylesheet's contract.

## 1.3.6

### Patch Changes

- 60d0840: The README documents every export with its signature, parameters and return value, namespace members included.

## 1.3.5

### Patch Changes

- b876925: Documents that `Button` defaults to `type="button"` and that a form's primary action needs `type="submit"`.

## 1.3.4

### Patch Changes

- `accentCard({ tone })` and `accentCardLabel({ tone })`: a block with an inset colored bar down its leading edge and a heading in the bar's color, with semantic, primary and custom (`--mol-accent`) tones.

## 1.3.3

### Patch Changes

- 44ba621: Search UI tokens: searchField, filterChip, kbd, resultList and friends, for search boxes and result lists.

## 1.3.2

### Patch Changes

- The spinner's warm glint now rides a peach overlay circle stacked over an
  always-opaque base stroke. Fading a stop of the base itself made part of each
  atom's rim semi-transparent, which showed the background through on light
  surfaces.

## 1.3.1

### Patch Changes

- Fixes the spinner mark's atom glints: the warm pulse now animates a peach
  stop's opacity over the light base instead of animating stop-color, which
  could not interpolate CSS `var()` colors and left the gradient flat.

## 1.3.0

### Minor Changes

- Adds `moleculeSpinnerMarkSvg` — the animated molecule spinner mark as a framework-agnostic SVG string (3-phase atom swap, swap-synced atom glints, seamless blue flow, `currentColor` mono mode), the single source every molecule.dev surface renders.

## 1.2.1

### Patch Changes

- e15c19a: Fleet audit fixes: add `borderL` and `alertLeftAccent` class-map tokens, implement the previously-dropped Alert `variant="left-accent"` (status-colored 4px leading bar, React + Vue), and change the button icon/spinner spacing tokens from `mr-2`/`ml-2` to `shrink-0` (the button's own `gap` already provides spacing — the stacked margins made icons sit off-center).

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
  - @molecule/app-bond@1.0.1
  - @molecule/app-i18n@1.0.1
