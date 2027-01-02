# @molecule/app-ide-panel-logic

## 1.12.4

### Patch Changes

- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.

## 1.12.3

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.12.2

### Patch Changes

- Use a gentle opacity pulse for the spinner under reduced motion, drop software-GPU pausing on the transform-only chat accent stripe, and avoid misclassifying multi-line tool errors containing "not found" as Not found.

## 1.12.1

### Patch Changes

- Use GPU-composited CSS transform and opacity animations for the molecule spinner mark and IDE chat user-message accent stripe to eliminate per-frame CPU/GPU rasterization.

## 1.12.0

### Minor Changes

- Add a configurable 15s `/autocheck` post-response lint/typecheck countdown (`autoCheckReducer`, `parseAutoCheckCommand`, `deferVerification`), make auto-commit countdowns cancelable, and hold auto-commit until verification checks succeed.

## 1.11.0

### Minor Changes

- Allow registered custom chat event cards to supply an optional inline `customNode` element rendered directly in the chat timeline.

## 1.10.2

### Patch Changes

- Format `check`, `run_tests`, `list_api_routes`, and `send_api_request` tool call cards with descriptive labels and outcomes, and render work-tray controls in a single unified left-aligned wrapping row without redundant file-count captions.

## 1.10.1

### Patch Changes

- Align IDE chat cards, composer tray, modals, and clickable context tooltip with crisp 3px corners, symmetric tray padding, and uniform label sizing.

## 1.10.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

## 1.9.0

### Minor Changes

- Adds Mistral EU model support (`mistral-large-4`, `mistral-5-flash`, `mistral-5-nano`), EU region flag handling, and Mistral bond improvements (multi-turn thinking replay, prompt caching keys, reasoning token reporting, HTTP 402 balance errors, `modelMap`, and `mistral-large-4` default).

## 1.8.0

### Minor Changes

- Add composable ChatWorkTrayItem component to place custom chips inside ChatPanel's work tray.

## 1.7.1

### Patch Changes

- Add optional `byId` attribution on setting/model/mode card events and omit the `— <name>` suffix for the viewer's own changes.

## 1.7.0

### Minor Changes

- Improve slash-command menu and model picker layout, add `/models` alias and provider filtering, sync host commands in `/settings`, and silently refresh stale model catalogs.

## 1.6.0

### Minor Changes

- Refine the IDE context usage hover tooltip and modal with structured cards, a remaining allowance meter, a stacked request-composition breakdown bar, and an area history chart.

## 1.5.0

### Minor Changes

- Sync server-side working checklists and active plan paths across chat history, live SSE/remote events, and all five IDE framework ports, and add expandable chip chevrons and Open plan actions to PlanCard.

## 1.4.3

### Patch Changes

- Guard IDE formatters, timestamp range handling, localStorage persistence, IME composition, keyboard shortcuts navigation, and Vue composer keydown listener cleanup.

## 1.4.2

### Patch Changes

- Requires `@molecule/app-ai-models` 1.4.0 (`peakPricing`) and `@molecule/app-i18n` 1.2.0 (`defaultValue_one`) or later, the first releases that declare what it uses.

## 1.4.1

### Patch Changes

- `chatCardStyle` takes the border's accent percentage, so a card can deepen its whole border on hover.

## 1.4.0

### Minor Changes

- Adds the chat panel's timeline, composer, dictation, tests, undo, stream, card-event, formatting and context-usage history logic, so every framework's chat panel runs the same rules.

## 1.3.1

### Patch Changes

- `autoCommitReducer` returns the same state for a `tick` at zero, so a countdown that keeps ticking there causes no re-render.

## 1.3.0

### Minor Changes

- Run the preview panel's behaviour from @molecule/app-ide-panel-logic so every framework's IDE shares it, export the command, setting and share label helpers, and fix chat panel, accessibility and translation details.

### Patch Changes

- The preview's loading overlay now fades out when the app appears instead of being removed and shown again, and the chat header's new-conversation button has a `data-mol-id`.

## 1.2.0

### Minor Changes

- The tests bar's and tests card's labels (`runningLabel`, `testsBarLabel`, `testsChipLabel`) are exported from `@molecule/app-ide-panel-logic/panels`, so every framework's IDE shows the same text.

## 1.1.0

### Minor Changes

- Add `@molecule/app-ide-panel-logic`, the framework-neutral logic of the IDE panels (slash commands, settings, chat utilities, the chat card style, custom event cards, shortcut matching, panel types), which `@molecule/app-ide-react` re-exports. `useKeyboardShortcuts` now fires an `allowInEditor` shortcut inside the Monaco editor, `ChatTimestamp` re-formats on a locale switch, and `findKeyboardShortcut` and `isShortcutBlockedByFocus` are new exports.

### Patch Changes

- The plan-review card says when approving the plan publishes the app and runs its test suite on the live app.
