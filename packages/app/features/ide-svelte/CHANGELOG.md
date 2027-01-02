# @molecule/app-ide-svelte

## 2.6.6

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.4

## 2.6.5

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.3

## 2.6.4

### Patch Changes

- Render markdown formatting in automatic platform chat messages while keeping user-typed text literal.

## 2.6.3

### Patch Changes

- Support word-boundary underscore italic and bold formatting in chat MarkdownContent while preserving snake_case identifiers.

## 2.6.2

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.2

## 2.6.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.1

## 2.6.0

### Minor Changes

- Add a configurable 15s `/autocheck` post-response lint/typecheck countdown (`autoCheckReducer`, `parseAutoCheckCommand`, `deferVerification`), make auto-commit countdowns cancelable, and hold auto-commit until verification checks succeed.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.0

## 2.5.5

### Patch Changes

- Right-align bottom action buttons on chat notice cards across all IDE framework packages.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.11.0

## 2.5.4

### Patch Changes

- Keep the composer work tray on a single horizontally scrollable row with non-shrinking chips so dynamic chip updates no longer cause wrapping flicker.

## 2.5.3

### Patch Changes

- Format `check`, `run_tests`, `list_api_routes`, and `send_api_request` tool call cards with descriptive labels and outcomes, and render work-tray controls in a single unified left-aligned wrapping row without redundant file-count captions.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.2

## 2.5.2

### Patch Changes

- Stack the chat work tray into two balanced rows when chips overflow, and prevent auto-commit from firing or showing "No changes to commit." on an already-clean tree.

## 2.5.1

### Patch Changes

- Align IDE chat cards, composer tray, modals, and clickable context tooltip with crisp 3px corners, symmetric tray padding, and uniform label sizing.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.1

## 2.5.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.0

## 2.4.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.9.0

## 2.4.0

### Minor Changes

- Add composable ChatWorkTrayItem component to place custom chips inside ChatPanel's work tray.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.8.0

## 2.3.2

### Patch Changes

- Fix doubled left padding on model picker rows in the IDE chat panel so row content aligns cleanly beside the provider accent bar.
- Add optional `byId` attribution on setting/model/mode card events and omit the `— <name>` suffix for the viewer's own changes.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.1

## 2.3.1

### Patch Changes

- Right-align the chat commit action as a split button with its changed-files disclosure arrow attached inside and align text sizing across all work-bar buttons.

## 2.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks
- Improve slash-command menu and model picker layout, add `/models` alias and provider filtering, sync host commands in `/settings`, and silently refresh stale model catalogs.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.0

## 2.2.0

### Minor Changes

- Refine the IDE context usage hover tooltip and modal with structured cards, a remaining allowance meter, a stacked request-composition breakdown bar, and an area history chart.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.6.0

## 2.1.0

### Minor Changes

- Sync server-side working checklists and active plan paths across chat history, live SSE/remote events, and all five IDE framework ports, and add expandable chip chevrons and Open plan actions to PlanCard.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.5.0

## 2.0.9

### Patch Changes

- Guard IDE formatters, timestamp range handling, localStorage persistence, IME composition, keyboard shortcuts navigation, and Vue composer keydown listener cleanup.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.3

## 2.0.8

### Patch Changes

- Restore inline file links and row typography in `ToolCallCard`, stack expanded `CommitCardItem` file lists below the header row, prevent region-pill overlap in the `ChatPanel` model picker, remove nested interactive controls in pending-file rows, and restore small text sizing in `ReportModal` and `ShareModal`.

## 2.0.7

### Patch Changes

- Accepts the next major version of the framework binding.

## 2.0.6

### Patch Changes

- Uses the dedicated feature imports from the framework binding.

## 2.0.5

### Patch Changes

- Restore readable spacing before dirty tab markers and verification advisories.

## 2.0.4

### Patch Changes

- Bug reports, sharing, quick pickers, the keyboard shortcuts reference and the chat panel overlay open as kit modals: Escape closes only the top one, focus stays inside and returns to the opener, and the page behind stops scrolling. Requires `@molecule/app-ai-models` 1.2.0, `@molecule/app-i18n` 1.2.0 and `@molecule/app-ui` 1.10.0 or later.
- Requires `@molecule/app-ai-models` 1.4.0 or later, which `@molecule/app-ide-panel-logic` needs.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.2

## 2.0.3

### Patch Changes

- Use the shared React-compatible inline style helper.

## 2.0.2

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.

## 2.0.1

### Patch Changes

- A work tray's chips keep the strips' order as strips come and go, and a strip's detail, actions and hint render only while they have something to show.
- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 2.0.0

### Major Changes

- `WorkspaceLayout` now takes the panes as data in `items` and renders one entry through its `children` snippet, so a pane that appears later is wrapped and gets its divider.

### Patch Changes

- The dock strip, the file-explorer context menu and the context-usage view now render their portaled content through `BodyPortal`, so it unmounts with its owner instead of moving nodes or removing the UI kit's portals by hand.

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
