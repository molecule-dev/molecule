# @molecule/app-ui-svelte

## 1.17.1

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.17.0

### Minor Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.16.3

### Patch Changes

- Separate switch touch target sizing (`switchBase`) from the painted pill track (`switchTrack`) across all UI frameworks so switches maintain a 44x44px hit area with a crisp compact pill.

## 1.16.2

### Patch Changes

- Render each canonical margin note once and move it responsively between gutter and phone panel with explicit section support, accept non-void promise retries safely in LoadErrorBanner across all UI frameworks, and preserve Markdown horizontal rules in Codex transcript exports.

## 1.16.1

### Patch Changes

- Updated dependencies
  - @molecule/app-overlay-dom@1.1.1

## 1.16.0

### Minor Changes

- Add `offset` positioning prop to `Dropdown`, streamline `LoadErrorBanner` into a compact inline row that merges `className`, and add a dedicated `title` header to the `UserMenu` drawer.

## 1.15.0

### Minor Changes

- Add controlled open state and icon-sized trigger to `UserMenu`, prevent initial position flicker in `Dropdown` and `Tooltip`, fix centered `Select` padding, and support `onClick` on `RichText`.

## 1.14.0

### Minor Changes

- Normalize `Input`, `Select`, `Textarea`, and native date/time control alignment, font sizes, line heights, and heights; default labeled fields to clickable top-left inside labels with `labelPosition="outside"` opt-in.

## 1.13.0

### Minor Changes

- Support composable `children` and `className` across all non-void UI kit components

## 1.12.8

### Patch Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 1.12.7

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.12.6

### Patch Changes

- Surface rejected ConfirmButton actions via onError or an inline alert, and render EmptyState titles as h2 to avoid heading-level skips.

## 1.12.5

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.12.4

### Patch Changes

- Type UI adapter component props, align prop exports across frameworks, and preserve accessible field and tab associations.
- Support custom CSS length values in `Container` `maxWidth`.

## 1.12.3

### Patch Changes

- Input, Textarea, and Select change handlers expose the field's string value through `event.target.value`.

## 1.12.2

### Patch Changes

- Accepts the next major version of the framework binding.
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.3.0

## 1.12.1

### Patch Changes

- Submit the name and value of a checked Switch with its form.

## 1.12.0

### Minor Changes

- Support focal wheel zoom and two-finger pinch through the drag binding.
- Support `lang` on Svelte labels and card descriptions.

### Patch Changes

- Show a refused request's server message under a `Form`, not the HTTP client's status line.
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.2.0

## 1.11.0

### Minor Changes

- Expose the typed text value from FloatingInput in every renderer. Use onValueChange in React, Solid, and Svelte, and the valueChange event in Vue and Angular.

## 1.10.0

### Minor Changes

- Open the file chooser from a separate button by calling `pick()` on the FileField instance bound with `bind:this`.

## 1.9.0

### Minor Changes

- Report changes to text fields, checkboxes, and switches through callbacks that receive the new value directly.

## 1.8.0

### Minor Changes

- Adds FileField for browsing and dropping files with shared filtering and portable selections.

## 1.7.0

### Minor Changes

- Modal takes `initialFocus`, the control that receives focus when it opens, and PromptDialog uses it to focus its input.
- Coordinates inline overlay dismissal, document-local positions and toast pauses with the shared platform.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-inline-style-dom@1.2.0
  - @molecule/app-overlay-dom@1.1.0

## 1.6.0

### Minor Changes

- Add mouse and pen hover and Ctrl-wheel zoom bindings for DOM elements.
- Expose a React-compatible inline style action and server serializer.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.1.0
  - @molecule/app-inline-style-dom@1.1.0

## 1.5.0

### Minor Changes

- Share pointer drag ownership across the web UI kits.

### Patch Changes

- Lays out Input, Select and Textarea wrappers as flex columns so a control's margin is the same on every renderer.
- Coordinate Escape, focus and body scroll with the other web UI kits' dialogs, drawers and menus, keep Dropdowns in the trigger's document, and render open dialogs inline during server rendering. Requires `@molecule/app-ui` 1.9.0.

## 1.4.4

### Patch Changes

- A form submits the last value of a repeated field name and keeps a `__proto__` field as an ordinary key; a prompt dialog lets the user retry when its submit handler throws.
- A growing text area counts its rows in the field's exact line height.

## 1.4.3

### Patch Changes

- ThemeToggle, LanguagePicker and LoadErrorBanner take `testId` and `automationId`, and SidebarUserCard takes `testId`, as in React.
- PageHeader breadcrumb links navigate through the app's router instead of reloading the page.
- `renderIcon` draws an icon set's prebuilt markup glyphs.

## 1.4.2

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it.

## 1.4.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.
- Add `PresentWhileContent`, an element in the page only while its content renders something, and `rendersContent`/`contentNodes` to read rendered content by React's `slot(node)` rule.
- ConfirmDialog and PromptDialog point the dialog at their heading only while the title renders something, and PromptDialog's input label follows a projected title as it changes.

## 1.4.0

### Minor Changes

- Dropdown's trigger snippet receives menu-button props to spread on its element; a snippet that does not use them is wrapped in the role="button" fallback.

### Patch Changes

- Portal content (Modal, Drawer, Dropdown menu, Tooltip, ToastContainer) now renders through `BodyPortal` and unmounts with its owner, so opening and closing one no longer removes other nodes in `document.body`, and a Dropdown between keyed siblings no longer leaves its trigger behind.
- Dropdown switches between the trigger's own element and the role="button" fallback whenever the trigger snippet starts or stops spreading the menu-button props, so an emptied and refilled trigger is wired again.

## 1.3.0

### Minor Changes

- `AuthGuard`, `SidebarLayout` and `TopNavLayout` without children render the binding's `RoutedView` (the matched child route).

### Patch Changes

- Fixes the code examples in the package docs so each one compiles as written.
- Requires a framework binding version that refuses a routing bond too old to give it a router.

## 1.2.1

### Patch Changes

- `Grid` sets only the gap and template properties it is given, so `columnGap` and `rowGap` no longer clear the `gap` it set or erase the same property from the caller's `style`.

## 1.2.0

### Minor Changes

- Export `ReactFormProps`, the name `@molecule/app-ui-react` gives the `Form` props.
- Matches `@molecule/app-ui-react`: a component's ref receives its main element, components forward every prop their types declare (`automationId` as `data-mol-id`, `id`, `title`, `aria-*` and DOM event handlers), Tabs, Accordion, Dropdown and Card honor `disabled`, and handlers are typed with the kit event types from `@molecule/app-ui`.

### Patch Changes

- Toast ids are unique across every `ToastProvider` on a page, and `useToast().addToast` types each toast prop.

## 1.1.7

### Patch Changes

- `Dropdown` no longer reports `openChange(false)` on mount, so a controlled menu mounted open stays open when its owner follows `openChange`.

## 1.1.6

### Patch Changes

- Importing the package before `setClassMap()` no longer throws: the class constants read at load are empty until a class map is bonded, and the class records (`cardPaddingMap`, `toastPositionClasses`, …) read the current class map on each access.

## 1.1.5

### Patch Changes

- ConfirmDialog and PromptDialog are named by their title and described by their description, the SidebarUserCard drawer is named "Account", and Tabs sets `aria-controls` only on the tab whose panel is rendered.
- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 1.1.4

### Patch Changes

- PageHeader's breadcrumb navigation label is translated (`ui.pageHeader.breadcrumbs`) and follows a locale switch.
- Interactive cards activate with Enter and Space, tabs take arrow keys on the focused tab, prompt dialogs focus their input on open, and Flex forwards every element prop.

## 1.1.3

### Patch Changes

- A controlled checkbox, switch or radio group now updates only the `checked` property after creation, as React does.

## 1.1.2

### Patch Changes

- The `svelte` peer range is `^5.0.0`: the components use Svelte 5 runes and do not run on Svelte 4.

## 1.1.1

### Patch Changes

- An open `Dropdown` no longer pulls focus back to its menu on a re-render after focus has left it, matching `@molecule/app-ui-react`.
- Lists keep each item's DOM node, and the focused item its focus, when items are replaced by equal ones or reordered, keyed the same way as `@molecule/app-ui-react`.
- Drop the unused `@molecule/app-auth` and `@molecule/app-routing` peer dependencies.

## 1.1.0

### Minor Changes

- `@molecule/app-ui-svelte` ships real Svelte components with the same names, props, markup and behavior as `@molecule/app-ui-react`, each with generated type declarations; the page shell's sidebar toggle label is translated.

### Patch Changes

- UI components re-render their translated text on a locale switch, as `@molecule/app-ui-react` does; `@molecule/app-angular`'s `useTranslation().t` and `useT()` make the view that calls them follow a locale switch.
- The Vue, Solid and Angular UI packages export every `@molecule/app-ui-react` component with the same names, props, markup and behavior, and each UI package declares its framework binding, and every package its types reference, as a peer.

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
