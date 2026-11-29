# @molecule/app-ai-chat-http

## 1.5.5

### Patch Changes

- Stream AI responses on Expo devices and generate chat message IDs across runtimes.

## 1.5.4

### Patch Changes

- Requires `@molecule/app-ai-chat` 1.7.0 (`billingAction`, `lastEventId`, `messageId`, `viaDictation`) or later, the first release that declares what it uses.

## 1.5.3

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.5.2

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.5.0

### Minor Changes

- 90906b0: Support durable queued messages with stable delivery acknowledgments, editing and cancellation during an active response.

## 1.4.0

### Minor Changes

- 4ae65a1: Sends Last-Event-ID on a resume and retries a resume answered 502/503/504 with backoff, so a dropped stream survives a rolling restart; a fresh send is never retried.

## 1.3.3

### Patch Changes

- 8929871: Resume sends (`resume: true`) now carry `Accept: text/event-stream`, so a server that is still streaming the turn can attach the request to the live stream (the `attached` frame) instead of refusing with 409 once the retry backoff runs out. New sends deliberately keep the 409-retry path — attaching never reads the request body, so a new message must serialize behind the running turn.

## 1.3.2

### Patch Changes

- 1630c79: Voice-dictated messages now carry a red mic badge in the chat: text dictated through the mic button flags the sent message `viaDictation` (persisted server-side, so the badge survives a reload), and the message header renders a muted-red mic beside the author name — same 16px icon box as the other header glyphs, with a "Dictated by voice" tooltip.

## 1.3.1

### Patch Changes

- ae549bc: A 409 that carries an error key (for example a project being deleted) is shown at once instead of being retried for minutes.

## 1.3.0

### Minor Changes

- Limit errors carry the billing action and upgrade tier through to the upgrade CTA.

## 1.2.0

### Minor Changes

- Limit errors now carry `billingAction` and `upgradeTier`, and the IDE passes them together with `limitType` to `buildUpgradeCta`, so the host renders the call-to-action that matches the user's billing state instead of a generic upgrade button.

## 1.1.0

### Minor Changes

- eded2d3: Adds a side-channel send for human-to-human chat messages (e.g. team notes): `ChatProvider.sendSideMessage` (optional, implemented by the HTTP bond on an independent request lifecycle) and a `sideChannel` option on `useChat`'s `sendMessage`. A side-channel message goes out immediately even while a turn is streaming — it never queues behind the active turn, never aborts the live stream, and never disrupts remote-turn tracking. Callers fall back to the normal send path on providers without side-channel support.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-ai-chat@1.0.1
  - @molecule/app-i18n@1.0.1
