# @molecule/app-ui-angular

## 1.18.1

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.18.0

### Minor Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.17.3

### Patch Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.

## 1.17.2

### Patch Changes

- Render each canonical margin note once and move it responsively between gutter and phone panel with explicit section support, accept non-void promise retries safely in LoadErrorBanner across all UI frameworks, and preserve Markdown horizontal rules in Codex transcript exports.

## 1.17.1

### Patch Changes

- Updated dependencies
  - @molecule/app-overlay-dom@1.1.1

## 1.17.0

### Minor Changes

- Add `offset` positioning prop to `Dropdown`, streamline `LoadErrorBanner` into a compact inline row that merges `className`, and add a dedicated `title` header to the `UserMenu` drawer.

## 1.16.0

### Minor Changes

- Add controlled open state and icon-sized trigger to `UserMenu`, prevent initial position flicker in `Dropdown` and `Tooltip`, fix centered `Select` padding, and support `onClick` on `RichText`.

## 1.15.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.14.0

### Minor Changes

- Support composable `children` and `className` across all non-void UI kit components

## 1.13.9

### Patch Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 1.13.8

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.
- Avoid `SVGElement.innerHTML` in `MolIconSvg` so path- and SVG-backed icons render cleanly under Angular SSR (Domino).

## 1.13.7

### Patch Changes

- Surface rejected ConfirmButton actions via onError or an inline alert, and render EmptyState titles as h2 to avoid heading-level skips.

## 1.13.6

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.13.5

### Patch Changes

- Type UI adapter component props, align prop exports across frameworks, and preserve accessible field and tab associations.
- Support custom CSS length values in `Container` `maxWidth`.

## 1.13.4

### Patch Changes

- Input, Textarea, and Select change handlers expose the field's string value through `event.target.value`.

## 1.13.3

### Patch Changes

- Accepts the next major version of the framework binding.
- Bind disabled, required, type, and name inputs on FloatingInput.
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.3.0

## 1.13.2

### Patch Changes

- Submit the name and value of a checked Switch with its form.

## 1.13.1

### Patch Changes

- Accordion: give each accordion its own trigger and content ids, so two accordions on one page no longer share ids and each `aria-controls` and `aria-labelledby` points at its own accordion.

## 1.13.0

### Minor Changes

- Support focal wheel zoom and two-finger pinch through the drag binding.
- Support binding `lang` on Angular labels and card descriptions.

### Patch Changes

- Show a refused request's server message under a `Form`, not the HTTP client's status line.
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.2.0

## 1.12.0

### Minor Changes

- Expose the typed text value from FloatingInput in every renderer. Use onValueChange in React, Solid, and Svelte, and the valueChange event in Vue and Angular.

## 1.11.0

### Minor Changes

- Open the file chooser from a separate button by calling `pick()` on the FileField instance returned by a view query.

## 1.10.0

### Minor Changes

- Emit the new text or checked state when users edit a text field, checkbox, or switch.

## 1.9.0

### Minor Changes

- Adds FileField for browsing and dropping files with shared filtering and portable selections.

## 1.8.0

### Minor Changes

- Modal takes `initialFocus`, the control that receives focus when it opens, and PromptDialog uses it to focus its input.
- Coordinates inline overlay dismissal, document-local positions and toast pauses with the shared platform.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-inline-style-dom@1.2.0
  - @molecule/app-overlay-dom@1.1.0

## 1.7.0

### Minor Changes

- Add mouse and pen hover and Ctrl-wheel zoom bindings for DOM elements.
- Expose React-compatible inline style helpers for Angular bindings.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.1.0
  - @molecule/app-inline-style-dom@1.1.0

## 1.6.0

### Minor Changes

- Share pointer drag ownership across the web UI kits.

### Patch Changes

- Lays out Input, Select and Textarea wrappers as flex columns so a control's margin is the same on every renderer.
- Coordinate Escape, focus and body scroll with the other web UI kits' dialogs, drawers and menus, keep Dropdowns in the trigger's document, and render open dialogs inline during server rendering. Requires `@molecule/app-ui` 1.9.0.

## 1.5.5

### Patch Changes

- A form submits the last value of a repeated field name and keeps a `__proto__` field as an ordinary key; a prompt dialog lets the user retry when its submit handler throws.
- A growing text area counts its rows in the field's exact line height.

## 1.5.4

### Patch Changes

- A FloatingInput puts its `automationId` on the input as `data-mol-id`, as the React kit does.

## 1.5.3

### Patch Changes

- ThemeToggle, LanguagePicker and LoadErrorBanner take `testId` and `automationId`, and SidebarUserCard takes `testId`, as in React.
- PageHeader breadcrumb links navigate through the app's router instead of reloading the page.

## 1.5.2

### Patch Changes

- Tooltip and Dropdown take an SVG element as their trigger, and Modal, Tooltip, the app shell's drawer and UserMenuPopover document `*molLazy` for content with state.

## 1.5.1

### Patch Changes

- ConfirmDialog and PromptDialog point the dialog at their heading only while the title renders something, and PromptDialog's input label follows a projected title as it changes.

## 1.5.0

### Minor Changes

- Add createDomContext, a context found through the rendered tree that each provider creates for itself (provideDomContext, removeDomContext, findDomContext and findDomContextIncludingSelf are deprecated); Switch, Toast, Tooltip, PanelCloseProvider and ResponsiveAppShell render with no host element, UserMenuPopover's host is its card, FormField places its field with no wrapper, and what a caller binds on the tag of Modal, Switch, Tooltip, LanguagePicker, ConfirmDialog and PromptDialog lands on the element React spreads it onto and follows later changes (Modal's and Tooltip's onDoubleClick input is deprecated: bind (dblclick) on the tag).
- Components that render without a host element need `provideDomPlacement()` from `@molecule/app-angular` in the application's providers (`provideMolecule()` includes it), and name it in their error when it is missing.

### Patch Changes

- Slot content a consumer adds after the first render now shows with its wrapper (FileCard actions, StatusBadge icon, ListingCardBody rows, ListingCardMedia children and overlay, NowPlayingBar trailing, QuizCard progress and explanation, UserChip subtitle), ListingCardMedia sets no image source while children replace the image, and `hasNodes` is deprecated.
- Tooltip, Dropdown, UserMenu and SidebarUserCard render their trigger where the component stands with no host element, as React's fragment does; the Dropdown trigger follows its projected content, and the UserMenuPopover panel is a single card element present only while open; a FormField child the consumer adds again is labelled again.
- `MoleculeToast` now hides when its duration ends, and a delayed `MoleculeTooltip` now shows and takes its position.

## 1.4.2

### Patch Changes

- Toasts and the app shell's top bar and sidebar show again in their place, and leave no empty element behind once removed.

## 1.4.1

### Patch Changes

- Style objects that set a shorthand and a longhand it covers (`gap` then `columnGap`) apply in the order written, as React applies them, instead of Angular's alphabetical order.

## 1.4.0

### Minor Changes

- `AuthGuard`, `SidebarLayout` and `TopNavLayout` without children render the binding's `RoutedView` (the matched child route).

### Patch Changes

- Requires a framework binding version that refuses a routing bond too old to give it a router.

## 1.3.1

### Patch Changes

- Modal, Dropdown, PromptDialog and ResponsiveAppShell move focus after Angular renders, the open drawer returns focus when it is destroyed, `Grid` no longer erases the caller's style properties, Table moves `id`, `title` and other rest attributes onto its `<table>`, and Alert, EmptyState, PageHeader, Toast and OptimisticToggleButton leave no `title` or `value` attribute on their host.

## 1.3.0

### Minor Changes

- Export the props types `@molecule/app-ui-react` exports (`ConfirmDialogProps`, `ResponsiveAppShellProps`, `ReactFormProps`, …); dialogs, banners and the shell render their node inputs given as data (`brand`, `actions`, `footer`, `loadingFallback`, …) as React does; add `ElementPropsWriter`, which writes React-spelled element props onto an element.
- A `data-mol-id` bound on a component's host reaches its element in the change detection that bound it, and follows a change (Modal, Tooltip, Input, Switch, Checkbox, Textarea, Table, Select); the component's own `automationId` still wins. Adds `adoptHostDataMolId` for components that render the id on an inner element.
- Matches `@molecule/app-ui-react`: a component's ref receives its main element, components forward every prop their types declare (`automationId` as `data-mol-id`, `id`, `title`, `aria-*` and DOM event handlers), Tabs, Accordion, Dropdown and Card honor `disabled`, and handlers are typed with the kit event types from `@molecule/app-ui`.

### Patch Changes

- Dropdown re-enables its trigger when `disabled` turns back to false.

## 1.2.1

### Patch Changes

- `Dropdown` no longer reports `openChange(false)` on mount, so a controlled menu mounted open stays open when its owner follows `openChange`.

## 1.2.0

### Minor Changes

- ConfirmDialog and PromptDialog are named by their title and described by their description, the SidebarUserCard drawer is named "Account", and Tabs sets `aria-controls` only on the tab whose panel is rendered. Modal now passes updated `aria-*` and `data-*` attributes to its dialog, and `reapplyRestAttributes` takes an `includeDescribedBy` option.

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 1.1.3

### Patch Changes

- Input, Select and Textarea move a re-bound rest attribute (an `aria-label` that follows the locale) onto their inner element instead of keeping the first value.
- PageHeader's breadcrumb navigation label is translated (`ui.pageHeader.breadcrumbs`) and follows a locale switch.
- Interactive cards activate with Enter and Space, tabs take arrow keys on the focused tab, prompt dialogs focus their input on open, and Flex forwards every element prop.

## 1.1.2

### Patch Changes

- A controlled checkbox, switch or radio group now updates only the `checked` property after creation, as React does.

## 1.1.1

### Patch Changes

- An open `Dropdown` no longer pulls focus back to its menu on a re-render after focus has left it, matching `@molecule/app-ui-react`.
- Lists keep each item's DOM node, and the focused item its focus, when items are replaced by equal ones or reordered, keyed the same way as `@molecule/app-ui-react`.

## 1.1.0

### Minor Changes

- The Vue, Solid and Angular UI packages export every `@molecule/app-ui-react` component with the same names, props, markup and behavior, and each UI package declares its framework binding, and every package its types reference, as a peer.

### Patch Changes

- Table keeps each row's DOM when rows keyed by `rowKey` are reordered, and uncontrolled Tabs keep their active tab when the tabs are reordered.
- UI components re-render their translated text on a locale switch, as `@molecule/app-ui-react` does; `@molecule/app-angular`'s `useTranslation().t` and `useT()` make the view that calls them follow a locale switch.

## 1.0.6

### Patch Changes

- The `@angular/*` peer ranges now accept every Angular 22 release, including the 22.2.3 these packages are tested with, and `createChangePasswordState` / `createPasswordResetState` accept the client `AUTH_CLIENT` provides.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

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
