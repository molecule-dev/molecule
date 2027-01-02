# @molecule/app-ide-solid

## 1.7.6

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.4

## 1.7.5

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.3

## 1.7.4

### Patch Changes

- Render markdown formatting in automatic platform chat messages while keeping user-typed text literal.

## 1.7.3

### Patch Changes

- Support word-boundary underscore italic and bold formatting in chat MarkdownContent while preserving snake_case identifiers.

## 1.7.2

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.2

## 1.7.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.1

## 1.7.0

### Minor Changes

- Add a configurable 15s `/autocheck` post-response lint/typecheck countdown (`autoCheckReducer`, `parseAutoCheckCommand`, `deferVerification`), make auto-commit countdowns cancelable, and hold auto-commit until verification checks succeed.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.0

## 1.6.5

### Patch Changes

- Right-align bottom action buttons on chat notice cards across all IDE framework packages.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.11.0

## 1.6.4

### Patch Changes

- Keep the composer work tray on a single horizontally scrollable row with non-shrinking chips so dynamic chip updates no longer cause wrapping flicker.

## 1.6.3

### Patch Changes

- Format `check`, `run_tests`, `list_api_routes`, and `send_api_request` tool call cards with descriptive labels and outcomes, and render work-tray controls in a single unified left-aligned wrapping row without redundant file-count captions.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.2

## 1.6.2

### Patch Changes

- Stack the chat work tray into two balanced rows when chips overflow, and prevent auto-commit from firing or showing "No changes to commit." on an already-clean tree.

## 1.6.1

### Patch Changes

- Align IDE chat cards, composer tray, modals, and clickable context tooltip with crisp 3px corners, symmetric tray padding, and uniform label sizing.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.1

## 1.6.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.0

## 1.5.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.9.0

## 1.5.0

### Minor Changes

- Add composable ChatWorkTrayItem component to place custom chips inside ChatPanel's work tray.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.8.0

## 1.4.2

### Patch Changes

- Fix doubled left padding on model picker rows in the IDE chat panel so row content aligns cleanly beside the provider accent bar.
- Add optional `byId` attribution on setting/model/mode card events and omit the `— <name>` suffix for the viewer's own changes.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.1

## 1.4.1

### Patch Changes

- Right-align the chat commit action as a split button with its changed-files disclosure arrow attached inside and align text sizing across all work-bar buttons.

## 1.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks
- Improve slash-command menu and model picker layout, add `/models` alias and provider filtering, sync host commands in `/settings`, and silently refresh stale model catalogs.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.0

## 1.3.0

### Minor Changes

- Refine the IDE context usage hover tooltip and modal with structured cards, a remaining allowance meter, a stacked request-composition breakdown bar, and an area history chart.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.6.0

## 1.2.0

### Minor Changes

- Sync server-side working checklists and active plan paths across chat history, live SSE/remote events, and all five IDE framework ports, and add expandable chip chevrons and Open plan actions to PlanCard.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.5.0

## 1.1.9

### Patch Changes

- Guard IDE formatters, timestamp range handling, localStorage persistence, IME composition, keyboard shortcuts navigation, and Vue composer keydown listener cleanup.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.3

## 1.1.8

### Patch Changes

- Restore inline file links and row typography in `ToolCallCard`, stack expanded `CommitCardItem` file lists below the header row, prevent region-pill overlap in the `ChatPanel` model picker, remove nested interactive controls in pending-file rows, and restore small text sizing in `ReportModal` and `ShareModal`.

## 1.1.7

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.6

### Patch Changes

- Uses the dedicated feature imports from the framework binding.

## 1.1.5

### Patch Changes

- The context usage card turns its padding into a style through the kit's shared `toStyleProps`, as the other renderers do.
- Bug reports, sharing, quick pickers, the keyboard shortcuts reference and the chat panel overlay open as kit modals: Escape closes only the top one, focus stays inside and returns to the opener, and the page behind stops scrolling. Requires `@molecule/app-ai-models` 1.2.0, `@molecule/app-solid` 3.17.0, `@molecule/app-ui` 1.10.0 and `@molecule/app-ui-solid` 1.6.0 or later.
- Requires `@molecule/app-ai-models` 1.4.0 and `@molecule/app-i18n` 1.2.0 or later, which `@molecule/app-ide-panel-logic` needs.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.2

## 1.1.4

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.
- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.3

### Patch Changes

- A work tray's chips keep the strips' order as strips come and go, and a strip's detail, actions and hint render only while they have something to show.

## 1.1.2

### Patch Changes

- The file-explorer context menu renders through `BodyPortal` and unmounts with its owner, and the dock strip's tray chip and detail portal into the tray elements without a wrapper element.

## 1.1.1

### Patch Changes

- `ActivityCard` deepens its whole border on hover and skill names keep their 500 weight, as in React.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.1

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-ide-react`: the same exports and props, rendering the same DOM.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.0
