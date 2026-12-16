# @molecule/app-ai-chat

## 1.9.1

### Patch Changes

- Add optional `byId` attribution on setting/model/mode card events and omit the `— <name>` suffix for the viewer's own changes.

## 1.9.0

### Minor Changes

- Sync server-side working checklists and active plan paths across chat history, live SSE/remote events, and all five IDE framework ports, and add expandable chip chevrons and Open plan actions to PlanCard.

## 1.8.1

### Patch Changes

- On repeated server errors the auto-retry waits longer each time (5, 10, 20, then 30 seconds) and shows the error once its attempts run out, instead of retrying every 5 seconds forever.

## 1.8.0

### Minor Changes

- Adds `createChatSession`, a framework-free chat session (streaming, queueing, retries, history) that every framework's `useChat` binding wraps.

## 1.7.3

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.7.2

### Patch Changes

- Verification badges now preserve and display non-blocking render-check-unavailable advisories.

## 1.7.0

### Minor Changes

- 0f4fb2f: Show context composition and background progress, and support durable editable messages queued during active turns.

## 1.6.0

### Minor Changes

- 4ae65a1: Adds ChatConfig.lastEventId so a resumed stream can continue from the last event the client saw.

## 1.5.2

### Patch Changes

- b525227: `BackgroundTaskState` carries an optional `description`, the reason a background command was started.

## 1.5.1

### Patch Changes

- 1630c79: Voice-dictated messages now carry a red mic badge in the chat: text dictated through the mic button flags the sent message `viaDictation` (persisted server-side, so the badge survives a reload), and the message header renders a muted-red mic beside the author name — same 16px icon box as the other header glyphs, with a "Dictated by voice" tooltip.

## 1.5.0

### Minor Changes

- 9194e79: Work that outlives the tool call that started it is now visible: a `background_task` stream event carries each detached command or subagent, `useChat` exposes them as `backgroundTasks`, and the chat panel shows what is running, for how long, and how each one ended.

## 1.4.0

### Minor Changes

- Limit errors now carry `billingAction` and `upgradeTier`, and the IDE passes them together with `limitType` to `buildUpgradeCta`, so the host renders the call-to-action that matches the user's billing state instead of a generic upgrade button.

## 1.3.0

### Minor Changes

- eded2d3: Adds a side-channel send for human-to-human chat messages (e.g. team notes): `ChatProvider.sendSideMessage` (optional, implemented by the HTTP bond on an independent request lifecycle) and a `sideChannel` option on `useChat`'s `sendMessage`. A side-channel message goes out immediately even while a turn is streaming — it never queues behind the active turn, never aborts the live stream, and never disrupts remote-turn tracking. Callers fall back to the normal send path on providers without side-channel support.

## 1.2.0

### Minor Changes

- 583cd49: Live collaborative chat streaming: pushed broadcast frames from a turn running elsewhere (a teammate's send, another tab) render in real time — text and thinking deltas, tool activity, verification, completion — via the new `useChat.applyRemoteEvent` ingestion path, with a `readOnly` watcher mode for viewers and a progress-preserving history reconcile. Agent-setting changes (model, effort, fast mode, max tool loops, processing region, auto-fix, auto-approve) surface as shared, attributed transcript cards through the new `setting` card kind.

## 1.1.0

### Minor Changes

- d15589c: Add team-only chat messages: `ChatMessage` gains a `teamOnly` flag (a human-only note the model never sees, rendered with author attribution) and the chat stream gains a `{ type: 'message'; message: ChatMessage }` event that appends a complete, non-streaming message to the transcript. The React `useChat` binding handles the new event via `appendCompleteMessage`, with the same id-based dedupe as card messages so a live team note is byte-identical to what history reloads.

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
